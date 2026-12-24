import { OU_LOAN_RESTRICTIONS_BASIS } from "../../estonian-tax-rules.js";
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

interface Opening {
  cents: number;
  claims: { cents: number; day: string; holder?: Holder; payment?: Movement }[];
  rows: Movement[];
}

// Each holder needs at most their largest daily shortfall from the shared
// opening. Compare the sum once, without guessing who owns the excess.
function checkOpening(account: number, opening: Opening, gapClients: Set<number>): Finding | undefined {
  if (!opening.claims.length) return;
  const clients = [...new Set(opening.rows.flatMap(r => r.client == null ? [] : [r.client]))].sort((a, b) => a - b);
  for (const id of clients) gapClients.add(id);
  const excess = opening.claims.reduce((sum, claim) => sum + claim.cents, -opening.cents);
  if (excess <= 0) return;
  const latest = opening.claims.reduce((a, b) => a.day >= b.day ? a : b);
  const cause = latest.payment?.j;
  const holders = opening.claims.sort((a, b) => b.cents - a.cents || b.day.localeCompare(a.day) ||
    (a.payment?.j.id ?? 0) - (b.payment?.j.id ?? 0)).slice(0, 10).map(({ holder, cents, day, payment }) => ({
    party: holder?.name, client_id: holder?.client?.id ?? payment?.client, dimension_id: payment?.dimension,
    repaid_above_own_loans: cents / 100, date: day, journal_id: payment?.j.id,
  }));
  // Keep the displayed peak payments ahead of newer, unrelated history
  // when the report limits journal references.
  const ids = new Set(holders.flatMap(h => h.journal_id == null ? [] : [h.journal_id]));
  for (const { j } of opening.rows.sort((a, b) => b.j.effective_date.localeCompare(a.j.effective_date))) {
    if (j.id != null) ids.add(j.id);
  }
  return {
    code: "loan_review", level: "question", date: latest.day, account_ids: [account], holders, count: opening.claims.length,
    journal_ids: [...ids].slice(0, 10), ...(ids.size > 10 ? { journal_count: ids.size } : {}),
    ...(clients.length === 1 ? { client_id: clients[0] } : clients.length ? { client_ids: clients } : {}),
    ...(cause?.id != null ? { cause_ids: ["journal:" + cause.id] } : {}),
    amounts: { opening: opening.cents / 100, peak_reversed: excess / 100 },
    message: "Laenude tagasimaksed ületasid põhiosa ka pärast kliendita algsaldo arvestamist.",
    question: "Kuidas jagunes algsaldo laenude vahel?",
    action: "Võrdle algsaldot, tagasimakseid ja tasaarvestusi laenulepingutega.",
  };
}

interface Evidence {
  openings: Map<number, Opening>;
  interest: Map<string, { earned: number; expense: number }>;
  gaps: Map<string, string>;
}

function review(data: YearLedger, holder: Holder | undefined, rows: Movement[], evidence: Evidence): Finding | undefined {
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
  const shared = new Map<number, {
    balance: number; role: "lent" | "borrowed"; peak: number; day: string; payment?: Movement; lastPayment?: Movement;
  }>();
  const lastByDirection: { lent?: Movement; borrowed?: Movement } = {};
  let lent = 0, borrowed = 0;
  const inspect = (day: string) => {
    // Net maturities for this holder first. Only the account with an
    // unassigned opening can explain any remaining shortfall.
    const net = { lent: balances.lent, borrowed: balances.borrowed };
    for (const state of shared.values()) {
      const need = Math.min(-state.balance, -net[state.role]);
      if (need <= 0) continue;
      net[state.role] += need;
      if (need > state.peak) {
        state.peak = need;
        // A repayment at another maturity can exhaust this holder's own
        // principal. Prefer this account when both were paid on the same day.
        const latest = lastByDirection[state.role];
        const payment = state.lastPayment?.j.effective_date === latest?.j.effective_date ? state.lastPayment : latest;
        state.payment = payment?.j.effective_date === day || day === data.period.from ? payment : undefined;
        state.day = state.payment?.j.effective_date ?? day;
      }
    }
    ({ lent, borrowed } = net);
    const reversed = Math.max(-lent, -borrowed);
    if (reversed <= peak) return;
    peak = reversed;
    date = day;
    const direction = -lent === peak ? "lent" : "borrowed";
    cause = before.find(r => r.j.effective_date === day && r.role === direction &&
      !shared.has(r.account) && r.j.operation_type !== "INITIAL" && r.cents < 0 && !corrections.has(r))?.j;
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
    if (r.role === "lent" || r.role === "borrowed") {
      const repayment = r.cents < 0 && r.j.operation_type !== "INITIAL";
      if (repayment) lastByDirection[r.role] = r;
      if (!evidence.openings.has(r.account)) continue;
      const state = shared.get(r.account) ?? { balance: 0, role: r.role, peak: 0, day };
      state.balance += r.cents;
      if (repayment) state.lastPayment = r;
      shared.set(r.account, state);
    }
  }
  inspect(day);
  for (const [id, state] of shared) {
    if (!state.peak) continue;
    const opening = evidence.openings.get(id)!;
    opening.claims.push({ cents: state.peak, day: state.day, holder, payment: state.payment });
    for (const r of before) if (r.account === id && !corrections.has(r)) opening.rows.push(r);
  }
  if (!holder) return;
  const later = rows.filter(r => r.j.effective_date > data.end && r.role === "advance" && r.j.operation_type !== "INITIAL");
  // A settlement that was itself reversed never closed the advance.
  const undone = new Set<Movement>();
  for (const r of later) {
    const original = r.j.parent_id != null && !undone.has(r) && later.find(o => o.j.id === r.j.parent_id &&
      o.account === r.account && o.cents === -r.cents && !undone.has(o));
    if (original) {
      undone.add(original);
      undone.add(r);
    }
  }
  for (const r of later) {
    if (undone.has(r)) continue;
    advanceAfter += r.cents;
    if (balances.advance + advanceAfter <= 0) cleared = true;
  }
  const { advance, earned, expense } = balances;
  const c = holder.client;
  const related = (lent || borrowed || peak) && holder.related;
  const missingInterest = (kind: "earned" | "expense") => {
    const role = kind === "earned" ? "lent" : "borrowed";
    // An unclaimed accrual may be under a separate servicing client.
    // It supports a gap, never attribution to a particular loan.
    const possible = [...evidence.interest.values()].some(totals => totals[kind] > 0);
    if (!possible) return true;
    const loan = before.find(r => r.role === role);
    const reason = evidence.gaps.get(holder.key) ?? `Kandel ${loan?.j.id} on laen.`;
    if (!reason.includes("intressikannet")) {
      evidence.gaps.set(holder.key, reason + " Aasta intressikannet ei saanud laenuga kindlalt siduda.");
    }
    return false;
  };
  const noInterest = (lent > 0 && earned <= 0 && missingInterest("earned")) ||
    (borrowed > 0 && expense <= 0 && missingInterest("expense"));
  const openAdvance = advance > 0 && !cleared;
  // A running account that changed direction but ended at zero leaves nothing
  // to correct in the balances. Show it without asking a question.
  // Opposite balances on two loan accounts are still open.
  const open = new Map<number, number>();
  for (const r of before) {
    if (r.role === "lent" || r.role === "borrowed") open.set(r.account, (open.get(r.account) ?? 0) + r.cents);
  }
  const settled = peak > 0 && [...open.values()].every(cents => !cents) && !lent && !borrowed && advance <= 0;
  const notes: string[] = [];
  if (peak) notes.push("Laenu saldo suund oli vähemalt ühel päeval vastupidine.");
  if (settled) notes.push("Perioodi lõpuks oli saldo null.");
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
    ...(settled ? { code: "loan_direction_settled", level: "info" } : { code: "loan_review", level: "question" }), date: date ?? data.end,
    ...(holder.name ? { party: holder.name } : {}),
    ...(c?.id != null ? { client_id: c.id } : clients.length === 1 ? { client_id: clients[0] } : {}),
    ...(clients.length > 1 ? { client_ids: clients } : {}), ...(dimensions.length ? { dimension_ids: dimensions } : {}),
    account_ids: [...new Set(references.map(r => r.account))],
    journal_ids: [...new Set(ids)],
    ...(cause?.id != null ? { cause_ids: ["journal:" + cause.id] } : {}),
    amounts: { lent: lent / 100, borrowed: borrowed / 100, advance: advance / 100, peak_reversed: peak / 100 },
    message: notes.join(" "),
    ...(!settled && { question: openAdvance && !peak && !lent && !borrowed ? "Milliste kulude katteks jäi ettemakse?"
      : "Kas saldod ja intressid vastavad kokkulepetele?" }),
    action: [peak || lent || borrowed ? "Võrdle põhiosa, intressi ja tasaarvestusi lepinguga. Laen võib olla intressita." : "",
      related && data.legalForm === "OU" && (lent > 0 || borrowed < 0) ?
        `Kontrolli osalust, juhatuse liikme rolli ja ${OU_LOAN_RESTRICTIONS_BASIS} erandeid.` : "",
      openAdvance ? "Võrdle ettemakset kuluaruannete ja tagastustega." : ""].filter(Boolean).join(" "),
  };
}

export function checkLoans(data: YearLedger): CheckResult {
  const roles = new Map(data.accounts.map(a => [a.id, loanRole(a)]));
  const creditNormal = new Set(data.accounts.filter(a => a.balance_type === "C").map(a => a.id));
  const holders = holderLookup(data);
  const groups = new Map<string, { holder: Holder; rows: Movement[] }>();
  const gaps = new Map<string, string>();
  const gapClients = new Set<number>();
  const evidence: Evidence = { openings: new Map(), interest: new Map(), gaps };
  const anonymous = new Map<number, Movement[]>();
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
      const journalHolder = holders.byClient(j.clients_id);
      const holder: Holder | undefined = dim ?? (common ? { key: "account:" + p.accounts_id } : journalHolder);
      const sign = (interest ? creditNormal.has(p.accounts_id) : kind === "borrowed") ? -1 : 1;
      const cents = sign * debit(p, j);
      if (interest && j.effective_date >= data.period.from && j.operation_type !== "INITIAL") {
        const key = holder?.key ?? "";
        const totals = evidence.interest.get(key) ?? { earned: 0, expense: 0 };
        totals[kind] += cents;
        evidence.interest.set(key, totals);
      }
      if (!holder) {
        const key = "unassigned:" + p.accounts_id;
        if ((kind === "lent" || kind === "borrowed") &&
          (j.effective_date < data.period.from || j.operation_type === "INITIAL")) {
          if (!evidence.openings.has(p.accounts_id)) {
            gaps.set(key, `Konto ${p.accounts_id} algsaldo jaotust ei saanud kontrollida. Kandel ${j.id} puudub klient.`);
            evidence.openings.set(p.accounts_id, { cents: 0, claims: [], rows: [] });
          }
          const opening = evidence.openings.get(p.accounts_id)!;
          opening.cents += cents;
          opening.rows.push({ j, role: kind, account: p.accounts_id, cents });
        } else if (!interest) {
          if (!gaps.has(key)) gaps.set(key, `Kande ${j.id} saldo omanikku ei saanud tuvastada.`);
          const list = anonymous.get(p.accounts_id) ?? [];
          list.push({ j, role: kind, account: p.accounts_id, cents });
          anonymous.set(p.accounts_id, list);
        }
        continue;
      }
      if (!interest && !common && (!holder.name || (!holder.client && kind !== "advance")) && !gaps.has(holder.key)) {
        gaps.set(holder.key, `Kande ${j.id} saldo omaniku ${holder.name ? "" : "nime ja "}seotust ei saanud kontrollida.`);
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
  for (const [id, opening] of evidence.openings) if (opening.cents <= 0) evidence.openings.delete(id);
  for (const [id, rows] of anonymous) if (evidence.openings.has(id)) review(data, undefined, rows, evidence);
  // Interest already attributed to a principal cannot explain a second loan.
  for (const [key, totals] of evidence.interest) {
    const rows = groups.get(key)?.rows;
    if (rows?.some(r => r.role === "lent")) totals.earned = 0;
    if (rows?.some(r => r.role === "borrowed")) totals.expense = 0;
  }
  for (const { holder, rows } of groups.values()) {
    const f = review(data, holder, rows, evidence);
    if (f) findings.push(f);
  }
  for (const [id, opening] of evidence.openings) {
    const f = checkOpening(id, opening, gapClients);
    if (f) findings.push(f);
  }
  return { findings, gaps: [...gaps.values()], ...(gapClients.size ? { gapClientIds: [...gapClients].sort((a, b) => a - b) } : {}) };
}
