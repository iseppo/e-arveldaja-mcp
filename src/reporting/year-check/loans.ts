import type { Account, Journal } from "../../types/api.js";
import { debit, holderLookup, principal, type Holder } from "./holders.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

type Role = "lent" | "borrowed" | "advance" | "earned" | "expense";
export function loanRole(a: Account): Role | undefined {
  const name = a.name_est + " " + a.name_eng;
  if (principal(a)) return a.account_type_est === "Varad" ? "lent" : "borrowed";
  if (a.account_type_est === "Varad" && /aruandva|aruandja|accountable person|reporting person|avansid töötaja/i.test(name)) return "advance";
  if (!/intress|interest/i.test(name)) return;
  if (a.account_type_est === "Tulud" || a.account_type_est === "Varad") return "earned";
  if (a.account_type_est === "Kulud" || a.account_type_est === "Kohustused") return "expense";
}

export function loanAccountIds(data: YearLedger) {
  return new Set(data.accounts.filter(loanRole).map(a => a.id));
}

interface Movement {
  j: Journal;
  cents: number;
  role: Role;
  account: number;
  dimension?: number;
  client?: number;
}

// A historical repayment may be missing its loan's opening holder. Compare
// all such repayments together so a common opening is never spent twice.
function unresolvedOpening(data: YearLedger, groups: Iterable<Movement[]>, opening: Map<number, number>) {
  const candidates = new Map<number, { total: number; rows: Movement[] }>();
  for (const rows of groups) {
    const accounts = new Map<number, Movement[]>();
    for (const r of rows) {
      if (!opening.has(r.account)) continue;
      const list = accounts.get(r.account) ?? [];
      list.push(r);
      accounts.set(r.account, list);
    }
    for (const [id, list] of accounts) {
      if (list.some(r => r.j.effective_date >= data.period.from && r.j.operation_type !== "INITIAL")) continue;
      const balance = list.reduce((sum, r) => sum + r.cents, 0);
      if (balance >= 0) continue;
      const candidate = candidates.get(id) ?? { total: 0, rows: [] };
      candidate.total -= balance;
      candidate.rows.push(...list);
      candidates.set(id, candidate);
    }
  }
  const unresolved = new Set<Movement>();
  for (const [id, group] of candidates) {
    if (group.total <= opening.get(id)!) for (const r of group.rows) unresolved.add(r);
  }
  return unresolved;
}

function review(data: YearLedger, holder: Holder, rows: Movement[]): Finding | undefined {
  const balances = { lent: 0, borrowed: 0, advance: 0, earned: 0, expense: 0 };
  let peak = 0, date: string | undefined, cause: Journal | undefined;
  let advanceAfter = 0, cleared = false;
  const before = rows.filter(r => r.j.effective_date <= data.end);
  const corrections = new Set<Movement>();
  for (const r of before) {
    if (r.j.parent_id == null) continue;
    const original = before.find(o => o.j.id === r.j.parent_id && o.j.operation_type !== "INITIAL" &&
      o.account === r.account && o.cents === -r.cents && !corrections.has(o));
    if (original) {
      corrections.add(original);
      corrections.add(r);
    }
  }
  const inspect = (day: string) => {
    const reversed = Math.max(-balances.lent, -balances.borrowed);
    if (reversed <= peak) return;
    peak = reversed;
    date = day;
    const direction = -balances.lent === peak ? "lent" : "borrowed";
    cause = before.find(r => r.j.effective_date === day && r.role === direction &&
      r.j.operation_type !== "INITIAL" && r.cents < 0 && !corrections.has(r))?.j;
  };
  let day = data.period.from;
  for (const r of before) {
    if (corrections.has(r)) continue;
    const current = r.j.effective_date >= data.period.from && r.j.operation_type !== "INITIAL";
    if (current && day !== r.j.effective_date) {
      inspect(day);
      day = r.j.effective_date;
    }
    if (current || (r.role !== "earned" && r.role !== "expense")) balances[r.role] += r.cents;
  }
  inspect(day);
  for (const r of rows) {
    if (r.j.effective_date <= data.end || r.role !== "advance" || r.j.operation_type === "INITIAL") continue;
    advanceAfter += r.cents;
    if (balances.advance + advanceAfter <= 0) cleared = true;
  }
  const { lent, borrowed, advance, earned, expense } = balances;
  const c = holder.client;
  const related = (lent || borrowed || peak) && holder.related;
  const noInterest = (lent > 0 && earned <= 0) || (borrowed > 0 && expense <= 0);
  const openAdvance = advance > 0 && !cleared;
  const notes: string[] = [];
  if (peak) notes.push("Laenu saldo suund oli vähemalt ühel päeval vastupidine.");
  if (noInterest) notes.push("Laenu jäägi juurde ei leidnud aasta intressikannet.");
  if (related) notes.push("Laen võib olla seotud isikuga.");
  if (openAdvance) notes.push("Aruandva isiku ettemakse jäi avatuks.");
  if (!notes.length) return;
  const references = before.filter(r => !corrections.has(r) && (r.role !== "advance" || openAdvance));
  const clients = [...new Set(references.flatMap(r => r.client == null ? [] : [r.client]))].sort((a, b) => a - b);
  const dimensions = [...new Set(references.flatMap(r => r.dimension == null ? [] : [r.dimension]))].sort((a, b) => a - b);
  const ids = references.reverse().flatMap(r => r.j.id == null ? [] : [r.j.id]);
  if (cause?.id != null) ids.unshift(cause.id);
  return {
    code: "loan_review", level: "question", date: date ?? data.end,
    ...(holder.name ? { party: holder.name } : {}),
    ...(c?.id != null ? { client_id: c.id } : clients.length === 1 ? { client_id: clients[0] } : {}),
    ...(clients.length > 1 ? { client_ids: clients } : {}), ...(dimensions.length ? { dimension_ids: dimensions } : {}),
    account_ids: [...new Set(references.map(r => r.account))],
    journal_ids: [...new Set(ids)],
    ...(cause?.id != null ? { cause_ids: ["journal:" + cause.id] } : {}),
    amounts: { lent: lent / 100, borrowed: borrowed / 100, advance: advance / 100, peak_reversed: peak / 100 },
    message: notes.join(" "),
    question: openAdvance && !peak && !lent && !borrowed ? "Milliste kulude katteks jäi ettemakse?"
      : "Kas saldod ja intressid vastavad kokkulepetele?",
    action: [peak || lent || borrowed ? "Võrdle põhiosa, intressi ja tasaarvestusi lepinguga. Laen võib olla intressita." : "",
      related && data.legalForm === "OU" && (lent > 0 || borrowed < 0) ?
        "Kontrolli osalust, juhatuse liikme rolli ja ÄS § 159 erandeid." : "",
      openAdvance ? "Võrdle ettemakset kuluaruannete ja tagastustega." : ""].filter(Boolean).join(" "),
  };
}

export function checkLoans(data: YearLedger): CheckResult {
  const roles = new Map(data.accounts.map(a => [a.id, loanRole(a)]));
  const creditNormal = new Set(data.accounts.filter(a => a.balance_type === "C").map(a => a.id));
  const holders = holderLookup(data);
  const groups = new Map<string, { holder: Holder; rows: Movement[] }>();
  const gaps = new Set<string>();
  const gapClients = new Set<number>();
  const opening = new Map<number, number>();
  let active = false;
  const journals = data.journals.filter(j => j.registered && !j.is_deleted && j.effective_date <= data.asOf &&
    !(j.effective_date > data.end && data.invalidEur?.has(j.id!)))
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date));
  for (const j of journals) {
    for (const p of j.postings) {
      const kind = roles.get(p.accounts_id);
      if (p.is_deleted || !kind || (j.effective_date > data.end && kind !== "advance")) continue;
      const interest = kind === "earned" || kind === "expense";
      if (!interest && j.effective_date <= data.end) active = true;
      const dim = holders.dimension(p);
      const common = !dim && kind === "advance" && p.accounts_dimensions_id != null;
      const holder: Holder | undefined = dim ?? (common ? { key: "account:" + p.accounts_id } : holders.byClient(j.clients_id));
      const sign = (interest ? creditNormal.has(p.accounts_id) : kind === "borrowed") ? -1 : 1;
      const cents = sign * debit(p, j);
      if (!holder) {
        if (!interest) gaps.add(`Kande ${j.id} saldo omanikku ei saanud tuvastada.`);
        if ((kind === "lent" || kind === "borrowed") && (j.effective_date < data.period.from || j.operation_type === "INITIAL")) {
          opening.set(p.accounts_id, (opening.get(p.accounts_id) ?? 0) + cents);
        }
        continue;
      }
      if ((kind === "lent" || kind === "borrowed") && holder.name && !holder.client) {
        gaps.add(`Kande ${j.id} saldo omaniku seotust ei saanud kontrollida.`);
      } else if (!interest && !common && !holder.name) {
        gaps.add(`Kande ${j.id} saldo omaniku nime ja seotust ei saanud kontrollida.`);
        if (!dim && j.clients_id != null) gapClients.add(j.clients_id);
      }
      const group = groups.get(holder.key) ?? { holder, rows: [] };
      group.rows.push({ j, role: kind, account: p.accounts_id, cents,
        client: dim || common ? holder.client?.id : j.clients_id ?? undefined, dimension: p.accounts_dimensions_id ?? undefined });
      groups.set(holder.key, group);
    }
  }
  if (!active) return { findings: [], notApplicable: "Laenude ja aruandvate isikute kandeid ei leitud." };
  const findings: Finding[] = [];
  const uncertain = unresolvedOpening(data, [...groups.values()].map(g => g.rows), opening);
  for (const r of uncertain) if (r.client != null) gapClients.add(r.client);
  for (const { holder, rows } of groups.values()) {
    const f = review(data, holder, rows.filter(r => !uncertain.has(r)));
    if (f) findings.push(f);
  }
  return { findings, gaps: [...gaps], ...(gapClients.size ? { gapClientIds: [...gapClients].sort((a, b) => a - b) } : {}) };
}
