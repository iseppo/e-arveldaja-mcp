import { bankTransactionDirection } from "../../bank-transaction-direction.js";
import { payrollLiabilityCandidates, resolvePayrollLiability, salaryPaymentEvidence } from "../../banking/salary-payment.js";
import { parseDescription } from "../../ledger-markers/description-codec.js";
import type { Journal, Posting, Transaction } from "../../types/api.js";
import { debit, holderLookup, principal, sameName, type Holder } from "./holders.js";
import { invoiceAccountIds } from "./invoices.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

type Purpose = "salary" | "dividend" | "rent" | "loan";
const label = { salary: "töötasule", dividend: "dividendile", rent: "rendile", loan: "laenule" };
const channel = /(?:maksu[\s-]*(?:ja\s*)?tolliamet|^e?mta$|riigikassa|rahandusministeerium|state treasury|tax and customs board|maksekeskus|payment (?:processor|intermediary)|^(?:wise|transferwise|stripe|paypal|montonio|everypay|adyen|paysera|mollie|klarna)\b)/i;

function purpose(t: Transaction): Purpose | undefined {
  const payee = t.bank_account_name?.trim();
  const narrative = parseDescription(t.description ?? "").narrative;
  const text = [payee ? narrative.replace(payee, "") : narrative, t.ref_number, t.bank_ref_number].join(" ");
  const possible: Purpose[] = [];
  if (salaryPaymentEvidence(t).explicitSalary) possible.push("salary");
  if (/(?:^|[^\p{L}])(?:üür|rendi|rent(?:al)?\b)/iu.test(text)) possible.push("rent");
  if (/(?:^|[^\p{L}])dividend/iu.test(text) && !/tulumaks|tax/i.test(text)) possible.push("dividend");
  if (/(?:^|[^\p{L}])(?:laen|loan\b)/iu.test(text) && !/intress|interest/i.test(text)) possible.push("loan");
  return possible.length === 1 ? possible[0] : undefined;
}

function roles(data: YearLedger) {
  const payroll = payrollLiabilityCandidates(resolvePayrollLiability(data.accounts));
  const liabilities = new Set<number>();
  const map = new Map<number, Purpose | "expense">();
  for (const a of data.accounts) {
    const name = a.name_est + " " + a.name_eng;
    if (a.account_type_est === "Kohustused" && (payroll.includes(a.id) ||
      /palgavõl|töötasuvõl|salary payable|wages payable/i.test(name))) {
      liabilities.add(a.id);
      map.set(a.id, "salary");
    } else if (a.account_type_est === "Kohustused" && /dividendi(?:de)? ?v[õo]l|dividends? payable/i.test(name)) {
      liabilities.add(a.id);
      map.set(a.id, "dividend");
    } else if (principal(a)) map.set(a.id, "loan");
    else if (a.account_type_est === "Kulud") {
      if (/üür|rendi|\brent\b/i.test(name)) map.set(a.id, "rent");
      else if (/palga|töötasu|salar(?:y|ies)|wages/i.test(name)) map.set(a.id, "salary");
      else if (!/intress|interest|maksu|tax|teenustasu|bank fee/i.test(name)) map.set(a.id, "expense");
    }
  }
  return { map, liabilities };
}

export function paymentAccountIds(data: YearLedger) {
  const ids = new Set([...roles(data).map].flatMap(([id, kind]) => kind === "expense" ? [] : [id]));
  const tx = new Set<number>();
  for (const t of data.transactions ?? []) {
    if (t.is_deleted || t.date < data.period.from || t.date > data.end) continue;
    if (t.accounts_id != null) ids.add(t.accounts_id);
    if (t.id != null) tx.add(t.id);
  }
  for (const j of data.journals) {
    if (j.operation_type !== "TRANSACTION" || j.operations_id == null || !tx.has(j.operations_id)) continue;
    for (const p of j.postings) if (!p.is_deleted) ids.add(p.accounts_id);
  }
  return ids;
}

interface Debt { holder?: Holder; credit: number; source: Journal }

export function checkPayments(data: YearLedger): CheckResult {
  const findings: Finding[] = [];
  if (!data.transactions) return { findings, gaps: ["Pangatehinguid ei saanud lugeda."] };
  const { map, liabilities } = roles(data);
  const controls = invoiceAccountIds({ ...data, salesDisabled: true });
  const suppliers = new Set(data.accounts.filter(a => a.account_type_est === "Kohustused" &&
    controls.has(a.id) && !map.has(a.id)).map(a => a.id));
  const expenses = new Set(data.accounts.filter(a => a.account_type_est === "Kulud").map(a => a.id));
  const fitsPurpose = (id: number, expected: Purpose) => map.get(id) === expected ||
    (expected === "rent" && (expenses.has(id) || map.get(id) === "salary" || suppliers.has(id)));
  const holders = holderLookup(data);
  const journals = data.journals.filter(j => j.registered && !j.is_deleted && j.effective_date <= data.asOf &&
    !(j.effective_date > data.end && data.invalidEur?.has(j.id!)))
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date) ||
      Number(a.operation_type === "TRANSACTION") - Number(b.operation_type === "TRANSACTION"));
  const tx = new Map<number, Transaction>();
  const gaps: string[] = [];
  const unclear: number[] = [];
  const debts = new Map<number, Map<string, Debt>>();
  const groups = new Map<string, { finding: Finding; cents: number }>();
  function record(finding: Finding, cents: number, expected: Purpose | undefined, payee: string | undefined, holder?: Holder) {
    // Unknown beneficiaries cannot be assumed to be the same person.
    const key = JSON.stringify([finding.code, expected, finding.account_ids, holder?.key,
      payee?.toLowerCase().replace(/\s+/g, " ") || finding.transaction_ids]);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { finding, cents });
      findings.push(finding);
      return;
    }
    const first = group.finding;
    group.cents += cents;
    first.count = (first.count ?? 1) + 1;
    first.amounts = { amount: group.cents / 100 };
    first.transaction_ids!.push(...finding.transaction_ids!);
    first.journal_ids!.push(...finding.journal_ids!);
    first.cause_ids!.push(...finding.cause_ids!);
    if (finding.dimension_ids) first.dimension_ids = [...new Set([...(first.dimension_ids ?? []), ...finding.dimension_ids])];
    if (finding.code === "payment_purpose_mismatch" && expected) {
      first.message = `${first.count} makse selgitus viitab ${label[expected]}, aga maksed on kirjendatud kontole ${first.account_ids![0]}.`;
      first.question = "Mille eest need maksed tehti?";
    } else {
      first.message = `${first.count} maksel erineb saaja nimi võla omaniku nimest.`;
    }
  }
  for (const t of data.transactions) {
    if (t.is_deleted || t.status !== "CONFIRMED" || t.date < data.period.from || t.date > data.end ||
      bankTransactionDirection(t) === "incoming") continue;
    if (t.id == null || t.accounts_id == null) gaps.push(`Pangatehingu ${t.id ?? "(ID puudub)"} kontot ei saanud määrata.`);
    else tx.set(t.id, t);
  }
  if (!tx.size && !gaps.length) return { findings, notApplicable: "Perioodil ei leitud kinnitatud väljamakseid." };
  const used = new Set<Journal>();
  function corrected(j: Journal, p: Posting, amount: number, t: Transaction, expected?: Purpose) {
    const bankDimension = t.accounts_dimensions_id ?? j.postings.find(q =>
      !q.is_deleted && q.accounts_id === t.accounts_id && debit(q, j) < 0)?.accounts_dimensions_id;
    const linked = (r: Journal) => j.id != null && r.parent_id === j.id;
    const match = journals.find(r => r !== j && !used.has(r) && r.effective_date >= j.effective_date &&
      r.operation_type !== "INITIAL" && (linked(r) || (j.clients_id != null && j.clients_id === r.clients_id)) &&
      r.postings.some(q => !q.is_deleted && q.accounts_id === p.accounts_id &&
        q.accounts_dimensions_id == p.accounts_dimensions_id && debit(q, r) === -amount) &&
      // Another drawdown can exactly mirror a repayment by the same person.
      // A bank reversal must point back to this payment on the same account.
      r.postings.some(q => !q.is_deleted && (q.accounts_id === t.accounts_id
        ? linked(r) && q.accounts_dimensions_id == bankDimension
        : expected && fitsPurpose(q.accounts_id, expected)) && debit(q, r) === amount));
    if (match) used.add(match);
    return !!match;
  }
  function inspect(t: Transaction, j: Journal) {
    const bank = t.accounts_id!;
    const paid = -j.postings.reduce((n, p) => !p.is_deleted && p.accounts_id === bank &&
      (p.accounts_dimensions_id == null || t.accounts_dimensions_id == null || p.accounts_dimensions_id === t.accounts_dimensions_id)
      ? n + debit(p, j) : n, 0);
    const bankName = t.bank_account_name?.trim();
    const clientName = holders.byClient(t.clients_id)?.name;
    if (paid < 0 || channel.test(bankName || clientName || "")) return;
    if (!paid) {
      gaps.push(`Kandes ${j.id} puudub tehingu ${t.id} pangakonto liikumine.`);
      return;
    }
    const expected = purpose(t);
    const debits = j.postings.filter(p => !p.is_deleted && p.type === "D" && debit(p, j) > 0);
    const lines = debits.filter(p => map.has(p.accounts_id));
    if (expected && !lines.length) {
      if (debits.length && debits.every(p => suppliers.has(p.accounts_id) || fitsPurpose(p.accounts_id, expected))) return;
      // Some liabilities are paid through an advance or clearing account.
      // Require the whole amount, the same holder and a matching settlement.
      const via = j.postings.find(p => !p.is_deleted && p.accounts_id !== bank && debit(p, j) === paid);
      if (via && corrected(j, via, paid, t, expected)) return;
      if (j.id != null) unclear.push(j.id);
      else gaps.push(`Tehingu ${t.id} kandel puudub tunnus.`);
      return;
    }
    const fits = expected && debits.some(p => fitsPurpose(p.accounts_id, expected));
    for (const p of lines) {
      const id = p.accounts_id;
      const amount = debit(p, j);
      const mismatch = expected && !fits;
      const liability = liabilities.has(id);
      if (!mismatch && !liability) continue;
      if (corrected(j, p, amount, t, mismatch ? expected : undefined)) continue;
      const base = { date: t.date, transaction_ids: [t.id!], journal_ids: [j.id!], account_ids: [id],
        amounts: { amount: amount / 100 }, cause_ids: ["journal:" + j.id, "transaction:" + t.id] };
      if (expected && mismatch) {
        record({ ...base, code: "payment_purpose_mismatch", level: "question",
          party: bankName || clientName,
          message: `Makse selgitus viitab ${label[expected]}, aga kanne on kontol ${id}.`,
          question: "Mille eest see makse tehti?",
          action: "Võrdle makse selgitust lepingu ja kande kontoga." }, amount, expected, bankName || clientName);
        return;
      }
      const payee = bankName || (t.clients_id !== j.clients_id ? clientName : undefined);
      const dim = holders.dimension(p);
      const open = [...(debts.get(id)?.values() ?? [])].filter(d => d.credit > 0);
      const unique = !dim && open.length === 1 && open[0].credit >= amount ? open[0] : undefined;
      const holder = dim ?? unique?.holder ?? holders.byClient(j.clients_id);
      if (!payee || !holder?.name) {
        gaps.push(`Tehingu ${t.id} kandel ${j.id} ei saanud võrrelda makse saajat võla omanikuga.`);
        continue;
      }
      if ([holder.name, holder.client?.alt_name, holder.client?.bank_account_custom_name]
        .some(name => name && sameName(name, payee))) continue;
      if (unique?.holder && unique.source.id != null) base.journal_ids.push(unique.source.id);
      record({ ...base, code: "payment_holder_mismatch", level: "question",
        party: holder.name + " / " + payee, client_id: holder.client?.id,
        ...(p.accounts_dimensions_id == null ? {} : { dimension_ids: [p.accounts_dimensions_id] }),
        message: "Võla omaniku nimi erineb pangamakse saaja nimest.",
        question: "Kas võla omanik lubas maksta teisele saajale?",
        action: "Võrdle saajat arvestuse või otsusega. Kontrolli ka volitust ja makse kättesaamist." }, amount, expected, payee, holder);
      return;
    }
  }
  for (const j of journals) {
    if (j.effective_date > data.end) break;
    if (j.operation_type === "TRANSACTION" && j.operations_id != null) {
      const t = tx.get(j.operations_id);
      if (t) {
        inspect(t, j);
        tx.delete(j.operations_id);
      }
    }
    for (const p of j.postings) {
      if (p.is_deleted || !liabilities.has(p.accounts_id)) continue;
      const holder = holders.dimension(p) ?? holders.byClient(j.clients_id);
      const key = holder?.key ?? "";
      const account = debts.get(p.accounts_id) ?? new Map<string, Debt>();
      const debt = account.get(key) ?? { holder, credit: 0, source: j };
      const change = -debit(p, j);
      if (change > 0) debt.source = j;
      debt.credit += change;
      account.set(key, debt);
      debts.set(p.accounts_id, account);
    }
  }
  if (unclear.length) {
    const more = unclear.length > 10 ? ` ja veel ${unclear.length - 10}` : "";
    gaps.push(`Makse otstarvet ei saanud kontrollida. Kanded ${unclear.slice(0, 10).join(", ")}${more}.`);
  }
  for (const id of tx.keys()) gaps.push(`Tehingu ${id} kinnitatud pangakannet ei leitud.`);
  for (const f of findings) if (f.count) f.journal_ids = [...new Set(f.journal_ids)];
  return { findings, gaps };
}
