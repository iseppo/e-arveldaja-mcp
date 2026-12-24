import { listAccountDimensionPostings, verifiedPostingEurAmount } from "../../account-postings.js";
import { findDuplicatePostingsInJournals } from "../../bank-posting-duplicate-guard.js";
import { bankTransactionDirection } from "../../bank-transaction-direction.js";
import { positiveEurAmount } from "../../banking/eur-amount-proof.js";
import { addUtcDays, businessDaysApart } from "../../date-utils.js";
import { loanRole } from "./loans.js";
import { exactCents } from "../../money-cents.js";
import { buildBankDimensionCandidates } from "../../resolution/bank-account-resolution.js";
import { isStrictDate } from "../../strict-date.js";
import { isNonVoidTransaction } from "../../transaction-status.js";
import type { Journal, Transaction } from "../../types/api.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

const cash = /(?:^|\s)(?:kassa|sularaha|cash (?:register|in hand)|petty cash)(?:\s|$)/iu;
const facility = /arvelduskrediit|krediidiliin|overdraft|credit (?:card|line)|krediitkaart/iu;
const broker = /maakler|broker|väärtpaberikonto|trading account|\blightyear\b/iu;
const bank = /panga(?:konto|arve|d)|arveldus(?:konto|arve)|(?:^|\s)(?:pank|pangad|bank|banks|cash)(?:\s|$)/iu;

export function bankAccountIds(data: YearLedger) {
  const linked = new Set(buildBankDimensionCandidates(data.bankAccounts ?? [], data.dimensions ?? [])
    .map(c => c.accounts_dimensions_id));
  const evidence = new Set((data.dimensions ?? []).filter(d => d.id && linked.has(d.id)).map(d => d.accounts_id));
  for (const t of data.transactions ?? []) {
    if (t.bank_accounts_id && t.accounts_id && isNonVoidTransaction(t)) evidence.add(t.accounts_id);
  }
  return new Set(data.accounts.filter(a => {
    const name = a.name_est + " " + a.name_eng;
    return a.account_type_est === "Varad" && a.balance_type === "D" && !a.is_fixed_asset && !loanRole(a) &&
      (evidence.has(a.id) || cash.test(name) || bank.test(name) || facility.test(name) || broker.test(name));
  }).map(a => a.id));
}

function statement(data: YearLedger, id: number, gaps: string[]) {
  if (data.end !== data.period.to) return;
  const rows = data.statements?.filter(s => s.dimensionId === id && s.date === data.end) ?? [];
  if (!rows.length) return;
  try {
    const amounts = new Set(rows.filter(r => r.currency === "EUR").map(r => exactCents(r.closingBalance)));
    if (amounts.size === 1 && rows.every(r => r.currency === "EUR")) return [...amounts][0];
  } catch { /* No comparison without a cent-exact EUR closing balance. */ }
  gaps.push("Alamkonto " + id + " väljavõtte lõppsaldo pole eurodes üheselt teada.");
}

type BankPosition = Pick<Transaction, "accounts_id" | "accounts_dimensions_id" | "date">;

function accountOf(data: YearLedger, tx: BankPosition) {
  return tx.accounts_id ?? data.dimensions?.find(d => d.id === tx.accounts_dimensions_id)?.accounts_id;
}

// A balanced import rebuts a suspected duplicate only on this very dimension.
// Never count unconfirmed transactions in the confirmed ledger balance.
export function statementAgrees(data: YearLedger, tx: BankPosition): boolean {
  const account = accountOf(data, tx);
  const dim = tx.accounts_dimensions_id;
  if (!account || !dim || data.incompleteOpening || data.statementGap || tx.date > data.end) return false;
  const expected = statement(data, dim, []);
  if (expected == null) return false;
  try {
    const rows = listAccountDimensionPostings(data.journals, account, { dateTo: data.end });
    if (!rows.some(r => r.accounts_dimensions_id === dim) || rows.some(r => !r.accounts_dimensions_id && r.amount)) return false;
    const total = rows.reduce((sum, r) => r.accounts_dimensions_id === dim
      ? sum + (r.type === "D" ? 1 : -1) * exactCents(r.amount) : sum, 0);
    return Number.isSafeInteger(total) && total === expected;
  } catch { return false; }
}

function unposted(data: YearLedger, transactions: Transaction[], gaps: string[]): Finding | undefined {
  const byId = new Map<number, Journal>();
  const byDate = new Map<string, Journal[]>();
  const linked = new Map<number, Journal[]>();
  for (const j of data.journals) {
    if (!j.registered || j.is_deleted || j.effective_date > data.end || j.operation_type === "INITIAL") continue;
    if (j.operation_type === "TRANSACTION" && j.operations_id) {
      if (!linked.has(j.operations_id)) linked.set(j.operations_id, []);
      linked.get(j.operations_id)!.push(j);
    }
    byId.set(j.id!, j);
    if (!byDate.has(j.effective_date)) byDate.set(j.effective_date, []);
    byDate.get(j.effective_date)!.push(j);
  }
  const used = new Set<string>();
  const pending: { id: number; date: string; cents: number }[] = [];
  for (const tx of transactions) {
    const proof = positiveEurAmount(tx);
    let cents: number | undefined;
    try { if (proof.ok) cents = exactCents(proof.value); } catch { /* unverified */ }
    if (cents == null) {
      gaps.push("Tehingu " + tx.id + " eurosummat ei saanud kontrollida.");
      continue;
    }
    const account = accountOf(data, tx);
    const direction = bankTransactionDirection(tx);
    const dim = tx.accounts_dimensions_id;
    const source = linked.get(tx.id!);
    if (source) {
      let net = 0;
      try {
        for (const j of source) for (const p of j.postings) {
          if (p.is_deleted || p.accounts_id !== account || (dim && p.accounts_dimensions_id !== dim)) continue;
          net += (p.type === "D" ? 1 : -1) * exactCents(verifiedPostingEurAmount(p, j));
        }
      } catch { net = NaN; }
      if ((direction === "unknown" ? Math.abs(net) : direction === "incoming" ? net : -net) !== cents) {
        gaps.push("Tehingu " + tx.id + " pangarida ei klapi kandega " + source.map(j => j.id).join(", ") + ".");
      }
      continue;
    }
    if (account) {
      const sides: ("C" | "D")[] = direction === "unknown" ? ["D", "C"] : [direction === "incoming" ? "D" : "C"];
      const matched = sides.some(side => {
        const match = findDuplicatePostingsInJournals(byDate.get(tx.date) ?? [], {
          accountId: account, dimensionId: dim ?? null, amount: cents / 100, direction: side, date: tx.date,
        }, { windowDays: 0, amountTolerance: 0 }).find(m => {
          if (m.amount == null || used.has([m.journal_id, account, dim, side].join("/"))) return false;
          const j = byId.get(m.journal_id)!;
          if (j.operation_type === "TRANSACTION") {
            // A paired transfer can already be registered under its other leg.
            return j.postings.some(p => !p.is_deleted && p.type !== side &&
              (p.accounts_id !== account || p.accounts_dimensions_id !== dim) &&
              transactions.some(t => t.id === j.operations_id && t.accounts_dimensions_id === p.accounts_dimensions_id));
          }
          return (!!tx.bank_ref_number && j.document_number === tx.bank_ref_number) ||
            (!!tx.clients_id && tx.clients_id === j.clients_id);
        });
        if (!match) return false;
        if (direction === "unknown") gaps.push("Tehingu " + tx.id + " suund pole võimaliku kande " + match.journal_id + " võrdluseks teada.");
        else used.add([match.journal_id, account, dim, side].join("/"));
        return true;
      });
      if (matched) continue;
    }
    pending.push({ id: tx.id!, date: tx.date, cents });
  }
  if (!pending.length) return;
  pending.sort((a,b) => b.cents - a.cents || a.id - b.id);
  const total = pending.reduce((s,t) => s + t.cents, 0);
  if (!Number.isSafeInteger(total)) { gaps.push("Kirjendamata tehingute summa on liiga suur."); return; }
  return {
    code: "unposted_bank_rows", level: "question", count: pending.length, date: pending.map(p => p.date).sort()[0],
    amounts: { total_absolute: total / 100, largest: pending[0].cents / 100 },
    transaction_ids: pending.map(p => p.id), cause_ids: pending.map(p => "transaction:" + p.id),
    message: "Pangatehingutele ei leidnud kinnitatud kannet. Summa hõlmab nii laekumisi kui ka makseid.",
    question: "Millised neist tehingutest on veel kirjendamata?",
    action: "Võrdle vanimat ja suurimaid tehinguid väljavõtte ning käsitsi tehtud kannetega.",
  };
}

export function checkBank(data: YearLedger): CheckResult {
  const gaps: string[] = [], findings: Finding[] = [];
  const accounts = bankAccountIds(data);
  const advances = new Set(data.accounts.filter(a => loanRole(a) === "advance").map(a => a.id));
  const transactions = (data.transactions ?? []).filter(t => {
    if (!isNonVoidTransaction(t)) return false;
    if (!isStrictDate(t.date) || !["PROJECT","CONFIRMED"].includes(t.status ?? "")) {
      gaps.push("Tehingu " + t.id + " kuupäev või olek pole teada.");
      return false;
    }
    if (t.date < data.period.from || t.date > data.end) return false;
    const account = accountOf(data, t);
    if (account && advances.has(account)) return false;
    if (account && accounts.has(account)) return true;
    gaps.push("Tehingu " + t.id + " pangakonto pole teada.");
    return false;
  });
  if (!data.transactions) gaps.push("Pangatehinguid ei saanud lugeda.");
  if (data.bankAccounts === null || data.dimensions === null) {
    gaps.push("Pangakontode seoseid alamkontodega ja krediidilimiite ei saanud täielikult kontrollida.");
  }
  const missing = unposted(data, transactions, gaps);
  if (missing) findings.push(missing);
  const balances: NonNullable<Finding["balances"]> = [];
  const statementDimensions = new Set((data.statements ?? []).filter(s => s.date === data.end)
    .map(s => s.dimensionId));
  const balanceCause = (account: number, dimension?: number) => "balance:" + account + "/" + (dimension ?? "");
  let checked = 0;
  for (const a of data.accounts.filter(a => accounts.has(a.id))) {
    const rows = listAccountDimensionPostings(data.journals, a.id, { dateTo: data.end });
    const later = listAccountDimensionPostings(data.journals.filter(j => j.effective_date <= data.asOf &&
      j.operation_type !== "INITIAL" && !data.invalidEur?.has(j.id!)), a.id,
      { dateFrom: addUtcDays(data.end, 1), dateTo: addUtcDays(data.end, 5) });
    const dimensions = new Set(rows.flatMap(r => r.accounts_dimensions_id ? [r.accounts_dimensions_id] : []));
    const mapped = data.dimensions?.filter(d => !d.is_deleted && d.accounts_id === a.id) ?? [];
    for (const d of mapped) if (d.id && statementDimensions.has(d.id)) dimensions.add(d.id);
    for (const t of transactions) if (accountOf(data, t) === a.id && t.accounts_dimensions_id) dimensions.add(t.accounts_dimensions_id);
    const unassigned = rows.find(r => !r.accounts_dimensions_id && r.amount);
    if (unassigned && (dimensions.size || mapped.length)) {
      gaps.push("Kandel " + unassigned.journal_id + " puudub alamkonto. Võrdle konto kogusaldot.");
      dimensions.clear();
    }
    if (!rows.length && !dimensions.size) continue;
    for (const id of dimensions.size ? [...dimensions].sort((a,b) => a-b) : [undefined]) {
      const d = id && data.dimensions?.find(d => d.id === id);
      const b = id && data.bankAccounts?.find(b => b.accounts_dimensions_id === id);
      const label = [a.name_est, a.name_eng, d && d.title_est, d && d.title_eng, b && b.account_name_est].join(" ");
      const days = new Map<string, number>();
      for (const r of rows) {
        if (id && r.accounts_dimensions_id !== id) continue;
        const day = r.date < data.period.from ? data.period.from : r.date;
        days.set(day, (days.get(day) ?? 0) + (r.type === "D" ? 1 : -1) * exactCents(r.amount));
      }
      const physical = cash.test(label);
      // Test each continuous deficit separately. Subsequent receipts can
      // explain settlement timing, but must never change the closing balance.
      if (!physical) for (const r of later) {
        if ((id && r.accounts_dimensions_id !== id) || (!id && unassigned && mapped.length)) continue;
        days.set(r.date, (days.get(r.date) ?? 0) + (r.type === "D" ? 1 : -1) * exactCents(r.amount));
      }
      let cents = 0, running = 0, low = 0, date = "";
      let episode: { start: string; date: string; low: number } | undefined;
      for (const day of [...days.keys()].sort()) {
        running += days.get(day)!;
        if (day <= data.end) {
          cents = running;
          if (cents < 0) episode ??= { start: day, date: day, low: cents };
          if (episode && cents < episode.low) { episode.low = cents; episode.date = day; }
        }
        if (episode && running >= 0) {
          if (episode.low < low && (physical || businessDaysApart(episode.start, day) > 3)) {
            ({ low, date } = episode);
          }
          episode = undefined;
        }
      }
      if (episode && episode.low < low) ({ low, date } = episode);
      if (!cents && !(id && statementDimensions.has(id)) &&
        !rows.some(r => r.date >= data.period.from && (!id || r.accounts_dimensions_id === id)) &&
        !transactions.some(t => t.accounts_dimensions_id === id)) continue;
      checked++;
      const expected = id ? statement(data, id, gaps) : undefined;
      if (expected !== cents) balances.push({ account_id: a.id, dimension_id: id, balance: cents / 100,
        ...(expected != null ? { statement: expected / 100, difference: (cents - expected) / 100 } : {}) });
      if (low >= 0 || facility.test(label) || broker.test(label) || (b && (b.credit_limit ?? 0) >= -low / 100)) continue;
      findings.push({
        code: "negative_cash", level: "question", date, amounts: { amount: -low / 100 },
        cause_ids: [balanceCause(a.id, id)],
        journal_ids: rows.filter(r => r.date === date && (!id || r.accounts_dimensions_id === id)).map(r => r.journal_id),
        account_ids: [a.id], dimension_ids: id ? [id] : undefined,
        message: physical ? "Kassa päevajääk oli negatiivne." : "Pangakonto päevajääk oli negatiivne.",
        question: physical ? "Kas kõik sularaha laekumised on kirjendatud?" : "Kas kontol oli arvelduskrediit või puudub mõni laekumine?",
        action: physical ? "Võrdle kandeid kassaraamatuga." : "Kontrolli päeva lõppsaldot väljavõttelt ja võrdle krediidilimiidiga.",
      });
    }
  }
  if (checked && data.statementGap) gaps.push(data.statementGap);
  // Preserve every balance on the paged findings, including for large charts.
  for (let i = 0; i < balances.length; i += 25) {
    const batch = balances.slice(i, i + 25);
    findings.push({
      code: "bank_balance", level: "question", balances: batch, count: balances.length, date: data.end,
      cause_ids: ["balance-confirmation", ...batch.map(b => balanceCause(b.account_id, b.dimension_id))],
      account_ids: [...new Set(batch.map(b => b.account_id))],
      message: data.end < data.period.to ? "Näidatud on esialgsed saldod kontrollipäeval."
        : "Kõiki aasta lõpu saldosid ei saanud väljavõttega kinnitada.",
      question: "Kas saldod ühtivad väljavõtete ja loetud sularahaga?",
      action: "Võrdle iga konto jääki sama päeva väljavõtte või kassaraamatuga.",
    });
  }
  return { findings, gaps, ...(!checked && !transactions.length ? { notApplicable: "Panga- ega kassaliikumisi või saldosid ei olnud." } : {}) };
}
