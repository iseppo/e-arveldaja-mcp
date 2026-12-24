import { verifiedPostingEurAmount } from "../../account-postings.js";
import { CALCULATED_RESULT_NAME, CURRENT_YEAR_PROFIT_NAME, RETAINED_EARNINGS_NAME } from "../../account-resolution.js";
import { dayAfter, dayBefore, shiftMonths, type FinancialPeriodAccounts } from "../../financial-period.js";
import { toCents } from "../../money-cents.js";
import { isOpeningBalanceJournal } from "../../opening-balance-journal.js";
import type { Account, Journal } from "../../types/api.js";
import {
  findExistingCloseJournals, isNumberedForOtherYear, isResultEntryShape, isRetainedTransferShape,
  isYearEndClosingJournal, netCredit, resolveCloseAccounts, resolveResultEntries, yearEndTransferDocumentNumber,
} from "../../year-end-closing-journal.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

const journalIds = (rows: Journal[]) => rows.flatMap(j => j.id == null ? [] : [j.id]);
const income = (a: Account) => a.account_type_est === "Tulud" || a.account_type_est === "Kulud";

// An ordinary asset or liability can legitimately be negative. Limit sign checks to
// one-sided roles and the chart's own positive-balance flag, never equity or tax.
function balanceRule(a: Account) {
  const name = a.name_est + " " + a.name_eng;
  if (/vahekonto|selgitamata|suspense|clearing account/i.test(name)) return "suspense";
  if (a.is_vat_account || /maksu|ettemaks|arvelduskrediit|overdraft|prepayment/i.test(name)) return;
  if (a.account_type_est === "Varad" && a.balance_type === "D" &&
      (a.requires_positive_balance || a.is_fixed_asset || /aruandva|accountable person|laenunõu|antud laen/i.test(name))) return "debit";
  if (a.account_type_est === "Kohustused" && a.balance_type === "C" &&
      (a.requires_positive_balance || /saadud laen|laenukohust|palgavõl|dividendivõl/i.test(name))) return "credit";
}

interface Position {
  account: Account;
  dimension?: number;
  client?: number;
  rule: NonNullable<ReturnType<typeof balanceRule>>;
  debit: number;
  later: number;
  linked: number;
  journals: Set<number>;
  reversals: Set<string>;
}

// On an account without a party or dimension, the same later amount alone
// is not evidence that the earlier transaction was reversed.
function postingSignature(journal: Journal, direction: number): string {
  return JSON.stringify(journal.postings.filter(p => !p.is_deleted).map(p => [
    p.accounts_id, p.accounts_dimensions_id, direction * (p.type === "D" ? 1 : -1) * toCents(verifiedPostingEurAmount(p, journal)),
  ]).sort());
}

function balanceQuestions(positions: Iterable<Position>, date: string): Finding[] {
  const questions: Finding[] = [];
  for (const { account, dimension, client, rule, debit, later, linked, journals } of positions) {
    const abnormal = (n: number) => rule === "suspense" ? n !== 0 : rule === "debit" ? n < 0 : n > 0;
    if (!abnormal(debit) || (!abnormal(debit + linked) && !abnormal(debit + later))) continue;
    const suspense = rule === "suspense";
    questions.push({
      code: suspense ? "suspense_balance" : "wrong_side_balance", level: "question", date,
      message: suspense ? "Vahekontole jäi saldo." : rule === "debit" ? "Varakontol on kreeditsaldo." : "Kohustise kontol on deebetsaldo.",
      question: suspense ? "Millise tehingu juurde see summa kuulub?" : "Kas summa on õigel kontol?",
      action: suspense ? "Võrdle kandeid alusdokumentidega." : "Kontrolli ettemakseid, tagastusi ja tasaarvestusi.",
      account_ids: [account.id], journal_ids: [...journals],
      ...(client === undefined ? {} : { client_id: client }),
      ...(dimension === undefined ? {} : { dimension_ids: [dimension] }),
      amounts: { debit_minus_credit: debit / 100, current_debit_minus_credit: (debit + later) / 100 },
    });
  }
  return questions;
}

// Standard-number fallbacks alone cannot establish the roles of a custom chart.
function resultAccountsKnown(chart: Map<number, Account>, ids: FinancialPeriodAccounts, data: YearLedger) {
  const unique = (role: RegExp) => data.accounts.filter(a => a.is_valid !== false && role.test(a.name_est)).length === 1;
  const summary = chart.get(ids.calculatedResult);
  const current = chart.get(ids.currentYearProfit);
  const retained = chart.get(ids.retainedEarnings);
  const override = data.closeAccounts && ids.currentYearProfit !== resolveCloseAccounts(data.accounts).currentYearProfit;
  return summary && income(summary) && unique(CALCULATED_RESULT_NAME) && CALCULATED_RESULT_NAME.test(summary.name_est) &&
    current?.account_type_est === "Omakapital" && current.id !== retained?.id &&
    (override || unique(CURRENT_YEAR_PROFIT_NAME) && CURRENT_YEAR_PROFIT_NAME.test(current.name_est)) &&
    retained?.account_type_est === "Omakapital" && unique(RETAINED_EARNINGS_NAME) && RETAINED_EARNINGS_NAME.test(retained.name_est);
}

function checkResult(
  data: YearLedger, ids: FinancialPeriodAccounts, rows: Journal[], expected: number, residualCents: number,
): Finding[] {
  const { period, year } = data;
  const next = dayAfter(period.to);
  const existing = findExistingCloseJournals(rows, year, ids, period, next);
  const entries = resolveResultEntries(rows, year, period, ids, expected, existing);
  const booked = netCredit(entries, ids.currentYearProfit);
  const findings: Finding[] = [];
  const remaining = rows.filter(j => !isOpeningBalanceJournal(j) && !entries.includes(j) &&
    j.effective_date >= period.from && j.effective_date <= period.to &&
    j.postings.some(p => !p.is_deleted && p.accounts_id === ids.calculatedResult));
  const entryIds = new Set(journalIds(entries));
  const laterCorrection = rows.filter(j => j.effective_date > period.to && !isOpeningBalanceJournal(j) &&
    j.parent_id != null && entryIds.has(j.parent_id) && isResultEntryShape(j, ids));
  const ambiguousLegacy = rows.filter(j => !isOpeningBalanceJournal(j) && j.effective_date <= period.to &&
    isYearEndClosingJournal(j, year, ids.currentYearProfit, ids.profitAndLoss) &&
    (!existing.legacy.includes(j) || !j.postings.some(p => !p.is_deleted && ids.profitAndLoss.has(p.accounts_id)) ||
      j.postings.some(p => !p.is_deleted && p.accounts_id !== ids.currentYearProfit && !ids.profitAndLoss.has(p.accounts_id))));
  const uncertain = ambiguousLegacy.length > 0 || existing.misdatedResult.length > 0 || existing.result.some(j => !isResultEntryShape(j, ids)) ||
    netCredit(remaining, ids.calculatedResult) !== 0;
  const account_ids = [ids.currentYearProfit, ids.retainedEarnings];
  const namedTransfer = yearEndTransferDocumentNumber(year);
  const premature = rows.filter(j => j.effective_date <= period.to && !isOpeningBalanceJournal(j) &&
    j.document_number === namedTransfer && isRetainedTransferShape(j, ids));
  const residual = (residualCents - toCents(netCredit(premature, ids.currentYearProfit))) / 100;
  const priorNumber = yearEndTransferDocumentNumber(Number(dayBefore(period.from).slice(0, 4)));
  const latePrior = rows.filter(j => j.effective_date > period.to && !isOpeningBalanceJournal(j) &&
    j.document_number === priorNumber && isRetainedTransferShape(j, ids));
  if (!uncertain && residual !== 0 && residual !== -netCredit(latePrior, ids.currentYearProfit)) {
    const prior = rows.filter(j => j.effective_date <= period.to &&
      j.postings.some(p => !p.is_deleted && (p.accounts_id === ids.currentYearProfit ||
        ((isOpeningBalanceJournal(j) || j.effective_date < period.from) &&
          (ids.profitAndLoss.has(p.accounts_id) || p.accounts_id === ids.calculatedResult)))));
    findings.push({
      code: "prior_result_residual", level: "question", date: period.to,
      message: "Tulemuse kontodel on lisaks kontrollitava aasta tulemusele jääk.",
      question: "Kas eelmiste aastate tulemus kanti edasi?",
      action: "Võrdle algsaldot ning jaotamata kasumi ja reservide kandeid eelmise aruandega.",
      amounts: { residual }, account_ids, journal_ids: journalIds([...prior.filter(j => !entries.includes(j)), ...latePrior]),
    });
  }
  if (uncertain || (entries.length && booked !== expected)) {
    findings.push({
      code: "closing_result_mismatch", level: uncertain || laterCorrection.length ? "question" : "error",
      message: laterCorrection.length ? "Lõpetamiskande parandus jääb järgmisse perioodi."
        : uncertain ? "Tulemuse kanded vajavad kontrolli."
        : "Kinnitatud lõpetamiskannete summa erineb aasta tulude ja kulude vahest.",
      ...(uncertain || laterCorrection.length ? { question: "Kas kannete kuupäevad ja kontod on õiged?" } : {}),
      action: "Võrdle lõpetamiskandeid kasumiaruandega. Kontrolli ka parandusi ja topeltkandeid.",
      amounts: { expected, booked }, account_ids: [ids.calculatedResult, ids.currentYearProfit],
      journal_ids: journalIds([...new Set([...entries, ...remaining, ...ambiguousLegacy, ...existing.misdatedResult, ...laterCorrection])]),
    });
    return findings;
  }

  const limit = shiftMonths(next, 12);
  const transfers = rows.filter(j => !isOpeningBalanceJournal(j) && !isNumberedForOtherYear(j, year) &&
    (j.document_number === namedTransfer || (j.effective_date >= next && j.effective_date < limit && isRetainedTransferShape(j, ids))));
  const transferred = -netCredit(transfers, ids.currentYearProfit);
  if (transfers.length && (premature.length || transferred !== expected || !entries.length || transfers.some(j => !isRetainedTransferShape(j, ids)))) {
    findings.push({
      code: "transfer_mismatch", level: "question", account_ids, amounts: { expected, transferred },
      journal_ids: journalIds([...entries, ...transfers]),
      message: "Tulemuse edasikandmine ei klapi lõpetamiskannetega.",
      question: "Millise aasta kohta need kanded käivad?",
      action: "Võrdle edasikantud summat aasta tulemusega ja kontrolli ka reserve.",
    });
  } else if (expected !== 0 && !transfers.length) {
    findings.push({
      code: entries.length ? "transfer_pending" : "closing_pending", level: "info",
      message: entries.length ? "Aasta tulemus on veel edasi kandmata." : "Aasta tulemuse lõpetamiskanne on veel kinnitamata.",
      action: "Kontrolli kandeid pärast aastaaruande koostamist.",
      amounts: { expected }, journal_ids: journalIds(entries), account_ids,
    });
  }
  return findings;
}

export function checkClosing(data: YearLedger): CheckResult & { assets: number | null } {
  const { period, end, accounts } = data;
  const rows = data.journals.filter(j => j.registered && !j.is_deleted && j.effective_date <= data.asOf);
  const ids = data.closeAccounts ?? resolveCloseAccounts(accounts);
  const chart = new Map(accounts.map(a => [a.id, a]));
  const rules = new Map<number, ReturnType<typeof balanceRule>>(accounts.map(a => [a.id, balanceRule(a)]));
  const findings: Finding[] = [];
  const gaps: string[] = [];
  const positions = new Map<string, Position>();
  const totals = { Varad: 0, Kohustused: 0, Omakapital: 0, Tulud: 0, Kulud: 0 };
  let profit = 0, current = 0, unknown = false;
  for (const journal of rows) {
    const after = journal.effective_date > end;
    const opening = isOpeningBalanceJournal(journal);
    if (opening && !after && journal.effective_date > period.from) gaps.push("Algbilanss on hilisem kui aasta algus. Kogu aasta tulemust ei saa võrrelda.");
    const movement = !opening && journal.effective_date >= period.from &&
      !isYearEndClosingJournal(journal, data.year, ids.currentYearProfit, ids.profitAndLoss);
    let debit = 0, credit = 0;
    let signature: string | undefined;
    for (const p of journal.postings) {
      if (p.is_deleted) continue;
      const cents = toCents(verifiedPostingEurAmount(p, journal));
      if (p.type === "D") debit += cents;
      else credit += cents;
      const signed = p.type === "D" ? cents : -cents;
      const a = chart.get(p.accounts_id);
      if (!a || !Object.hasOwn(totals, a.account_type_est)) {
        if (!after) unknown = true;
        continue;
      }
      if (!after) {
        totals[a.account_type_est as keyof typeof totals] += signed;
        if (p.accounts_id === ids.currentYearProfit) current -= signed;
        if (movement && ids.profitAndLoss.has(p.accounts_id)) profit -= signed;
      }
      const rule = rules.get(a.id);
      if (!rule) continue;
      const dimension = p.accounts_dimensions_id ?? undefined;
      const byParty = a.requires_client || /aruandva|accountable person|laen|dividendivõl|palgavõl/i.test(a.name_est);
      const client = byParty ? journal.clients_id ?? undefined : undefined;
      const key = a.id + "/" + dimension + "/" + client;
      const pos: Position = positions.get(key) ?? { account: a, dimension, client, rule, debit: 0, later: 0, linked: 0,
        journals: new Set<number>(), reversals: new Set<string>() };
      const anonymous = client == null && dimension == null;
      if (anonymous) signature ??= postingSignature(journal, after ? -1 : 1);
      if (after) {
        pos.later += signed;
        if (!opening && (!anonymous || (signature && pos.reversals.has(signature)) || (journal.parent_id != null && pos.journals.has(journal.parent_id)))) {
          pos.linked += signed;
        }
      } else {
        pos.debit += signed;
        if (signature) pos.reversals.add(signature);
        if (journal.id != null) pos.journals.add(journal.id);
      }
      positions.set(key, pos);
    }
    if (after || debit === credit) continue;
    findings.push({
      code: opening ? "opening_imbalance" : "journal_imbalance", level: "error", date: journal.effective_date,
      message: opening ? "Algbilansi deebet ja kreedit ei võrdu." : "Kinnitatud kande deebet ja kreedit ei võrdu.",
      action: "Kontrolli kande ridu ja eurosummasid e-arveldajas.",
      amounts: { debit: debit / 100, credit: credit / 100, difference: (debit - credit) / 100 },
      journal_ids: journalIds([journal]),
    });
  }
  if (unknown) gaps.push("Kõigi kontode liigid pole teada. Bilanssi ja tulemust ei saa võrrelda.");
  // Revenue and expenses carry forward. The summary debit cancels closed
  // profits in open P&L, so equity includes each year's result exactly once.
  const openProfit = -totals.Tulud - totals.Kulud;
  const equity = -totals.Omakapital + openProfit;
  const difference = totals.Varad + totals.Kohustused - equity;
  if (!unknown && difference !== 0) findings.push({
    code: "balance_sheet_imbalance", level: "error", date: end,
    message: "Varad ei võrdu kohustiste ja omakapitali summaga.",
    action: "Kontrolli algbilanssi ja tasakaalust väljas kandeid.",
    amounts: { assets: totals.Varad / 100, liabilities: -totals.Kohustused / 100, equity: equity / 100, difference: difference / 100 },
    journal_ids: findings.flatMap(f => f.journal_ids ?? []),
  });
  if (end < period.to) gaps.push("Majandusaasta pole veel lõppenud. Lõpetamiskandeid ei kontrollitud.");
  if (!resultAccountsKnown(chart, ids, data)) gaps.push("Tulemuse ja selle edasikandmise kontosid ei saanud kindlalt tuvastada.");
  if (findings.length) gaps.push("Tasakaalust väljas kannete tõttu jäi aasta tulemuse kontroll pooleli.");
  if (!gaps.length) {
    findings.push(...checkResult(data, ids, rows, profit / 100, current + openProfit - profit));
  }
  findings.push(...balanceQuestions(positions.values(), end));
  return { findings, gaps, assets: unknown || difference !== 0 ? null : totals.Varad / 100 };
}
