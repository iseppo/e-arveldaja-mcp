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
function causes(rows: Journal[]) {
  const ids = journalIds(rows.filter(j => !isOpeningBalanceJournal(j)));
  return ids.length ? { cause_ids: [...new Set(ids)].map(id => "journal:" + id) } : {};
}
const income = (a: Account) => a.account_type_est === "Tulud" || a.account_type_est === "Kulud";
const accountable = /aruandva|accountable person/i;
const clearing = /vahekonto|clearing account/i;
const nameOf = (a: Account) => a.name_est + " " + a.name_eng;
const partyAccount = (a: Account) => a.requires_client || accountable.test(nameOf(a)) ||
  /laen|dividendivõl|palgavõl/i.test(nameOf(a));

// An ordinary asset or liability can legitimately be negative. Limit sign checks to
// one-sided roles and the chart's own positive-balance flag, never equity or tax.
function balanceRule(a: Account) {
  const name = nameOf(a);
  if (clearing.test(name) || /selgitamata|suspense/i.test(name)) return "suspense";
  if (a.is_vat_account || /maksu|ettemaks|arvelduskrediit|overdraft|prepayment/i.test(name)) return;
  if (a.account_type_est === "Varad" && a.balance_type === "D" &&
      (a.requires_positive_balance || a.is_fixed_asset || accountable.test(name) || /laenunõu|antud laen/i.test(name))) return "debit";
  if (a.account_type_est === "Kohustused" && a.balance_type === "C" &&
      (a.requires_positive_balance || /saadud laen|laenukohust|palgavõl|dividendivõl/i.test(name))) return "credit";
}

function transferRules({ year, period }: YearLedger, ids: FinancialPeriodAccounts) {
  const next = dayAfter(period.to);
  const limit = shiftMonths(next, 12);
  const namedTransfer = yearEndTransferDocumentNumber(year);
  const priorNumber = yearEndTransferDocumentNumber(Number(dayBefore(period.from).slice(0, 4)));
  return {
    namedTransfer,
    current: (j: Journal) => !isOpeningBalanceJournal(j) && !isNumberedForOtherYear(j, year) &&
      (j.document_number === namedTransfer || (j.effective_date >= next && j.effective_date < limit && isRetainedTransferShape(j, ids))),
    latePrior: (j: Journal) => j.effective_date > period.to && !isOpeningBalanceJournal(j) &&
      j.document_number === priorNumber && isRetainedTransferShape(j, ids),
  };
}

export function readsLaterClosing(data: YearLedger, journal: Journal, account: Account, active?: ReadonlySet<number>): boolean {
  const ids = data.closeAccounts ?? resolveCloseAccounts(data.accounts, undefined, data.profitAccountRule);
  if (account.id === ids.currentYearProfit) {
    const rules = transferRules(data, ids);
    if (rules.current(journal) || rules.latePrior(journal)) return true;
  }
  // Anonymous reversals are matched by the whole journal, including the counter-account.
  return journal.postings.some(p => !p.is_deleted && (!active || active.has(p.accounts_id)) &&
    data.accounts.some(a => a.id === p.accounts_id && balanceRule(a)));
}

// Decide granularity before reading balances. The shop on a receipt is not
// the holder of a dimension. Partial client coverage gives no reliable split.
function holderAccounts(data: YearLedger, rows: Journal[], rules: ReadonlyMap<number, ReturnType<typeof balanceRule>>) {
  const dimensions = new Set(data.dimensions?.filter(d => !d.is_deleted).map(d => d.accounts_id));
  const clients = new Set(data.accounts.filter(partyAccount).map(a => a.id));
  const missingDimension = new Map<number, Journal>();
  const missingClient = new Map<number, Journal>();
  const parties = new Map<number, Set<number>>();
  const active = new Set<number>();
  const gapClientIds = new Set<number>();
  const gaps: string[] = [];
  for (const j of rows) {
    const after = j.effective_date > data.end;
    if (after && data.invalidEur?.has(j.id!)) continue;
    for (const p of j.postings) {
      const id = p.accounts_id;
      if (p.is_deleted || !rules.get(id) || (after && !active.has(id))) continue;
      active.add(id);
      if (p.accounts_dimensions_id != null) dimensions.add(id);
      else if (!missingDimension.has(id)) missingDimension.set(id, j);
      if (!clients.has(id)) continue;
      if (j.clients_id == null) {
        if (!missingClient.has(id)) missingClient.set(id, j);
      } else {
        const holders = parties.get(id) ?? new Set<number>();
        holders.add(j.clients_id);
        parties.set(id, holders);
      }
    }
  }
  for (const id of active) {
    const byDimension = dimensions.has(id);
    if (byDimension) clients.delete(id);
    const missing = byDimension ? missingDimension.get(id) : missingClient.get(id);
    if (!missing) continue;
    dimensions.delete(id);
    clients.delete(id);
    if (byDimension || (parties.get(id)?.size ?? 0) > 1) {
      const field = byDimension ? "dimensioon" : "klient";
      gaps.push(`Konto ${id} kandel ${missing.id ?? "(ID puudub)"} puudub ${field}. Kontrolliti ainult konto kogusaldot.`);
      if (!byDimension) for (const client of parties.get(id) ?? []) gapClientIds.add(client);
    }
  }
  return { dimensions, clients, gaps, gapClientIds: [...gapClientIds].sort((a, b) => a - b) };
}

interface Position {
  account: Account;
  dimension?: number;
  client?: number;
  rule: NonNullable<ReturnType<typeof balanceRule>>;
  debit: number;
  later: number;
  linked: number;
  cleared: boolean;
  changed: boolean;
  costDebt: number;
  journals: Set<number>;
  reversals: Set<string>;
}

// On an anonymous suspense account an equal amount alone cannot prove
// reversal. A clearing account or known holder can also settle in parts.
const canSettleByTotal = (p: Position) => p.dimension != null || partyAccount(p.account) || clearing.test(nameOf(p.account));

function postingSignature(journal: Journal, direction: number): string {
  return JSON.stringify(journal.postings.filter(p => !p.is_deleted).map(p => [
    p.accounts_id, p.accounts_dimensions_id, direction * (p.type === "D" ? 1 : -1) * toCents(verifiedPostingEurAmount(p, journal)),
  ]).sort());
}

function balanceSummary(group: Position[], date: string): Pick<Finding, "account_ids" | "journal_ids" | "client_id" |
  "dimension_ids" | "amounts" | "count" | "largest" | "date"> {
  const dimensions = group.flatMap(p => p.dimension == null ? [] : [p.dimension]);
  return {
    date, count: group.length, account_ids: [...new Set(group.map(p => p.account.id))],
    journal_ids: [...new Set(group.flatMap(p => [...p.journals]))],
    ...(dimensions.length ? { dimension_ids: dimensions } : {}),
    ...(group.length === 1 && group[0].client != null ? { client_id: group[0].client } : {}),
    largest: [...group].sort((a, b) => Math.abs(b.debit) - Math.abs(a.debit)).slice(0, 5).map(p => ({
      ...(p.dimension == null ? {} : { dimension_id: p.dimension }),
      ...(p.client == null ? {} : { client_id: p.client }),
      debit_minus_credit: p.debit / 100,
    })),
    amounts: {
      debit_minus_credit: group.reduce((sum, p) => sum + p.debit, 0) / 100,
      current_debit_minus_credit: group.reduce((sum, p) => sum + p.debit + p.later, 0) / 100,
      total_absolute: group.reduce((sum, p) => sum + Math.abs(p.debit), 0) / 100,
    },
  };
}

function balanceQuestions(positions: Position[], date: string, assetsCents: number | null): Finding[] {
  const groups = new Map<number, Position[]>();
  const residuals: Position[] = [];
  const debts = new Map<number, Position[]>();
  const totals = new Map<number, number>();
  for (const p of positions) totals.set(p.account.id, (totals.get(p.account.id) ?? 0) + p.debit);
  const unresolved = positions.filter(p => {
    const abnormal = (n: number) => p.rule === "suspense" ? n !== 0 : p.rule === "debit" ? n < 0 : n > 0;
    return totals.get(p.account.id) !== 0 && abnormal(p.debit) && !p.cleared &&
      (abnormal(p.debit + p.later) || (!canSettleByTotal(p) && abnormal(p.debit + p.linked)));
  });
  // Triage only. The entire group must fit within 0.1% of assets (EUR 2–50),
  // and unexplained clearing balances together must stay within the floor.
  const floor = 200;
  const limit = assetsCents == null ? 0 : Math.min(5000, Math.max(floor, assetsCents / 1000));
  const unchanged = unresolved.filter(p => !p.changed);
  const total = unchanged.reduce((sum, p) => sum + Math.abs(p.debit), 0);
  const suspense = unchanged.reduce((sum, p) => sum + (p.rule === "suspense" ? Math.abs(p.debit) : 0), 0);
  for (const p of unresolved) {
    if (!p.changed && total <= limit && (p.rule !== "suspense" || suspense <= floor)) {
      residuals.push(p);
      continue;
    }
    const byAccount = p.debit < 0 && p.costDebt >= -p.debit ? debts : groups;
    const group = byAccount.get(p.account.id) ?? [];
    group.push(p);
    byAccount.set(p.account.id, group);
  }
  const findings: Finding[] = [];
  for (const group of groups.values()) {
    const { rule } = group[0];
    const suspense = rule === "suspense";
    const summary = balanceSummary(group, date);
    findings.push({
      ...summary, code: suspense ? "suspense_balance" : "wrong_side_balance", level: "question",
      ...(group.length === 1 && group[0].changed && summary.journal_ids?.length === 1
        ? { cause_ids: ["journal:" + summary.journal_ids[0]] } : {}),
      message: suspense ? "Vahekontole jäi saldo." : rule === "debit" ? "Varakontol on kreeditsaldo." : "Kohustise kontol on deebetsaldo.",
      question: suspense ? "Milliste tehingute juurde need summad kuuluvad?" : "Kas summad on õigel kontol?",
      action: suspense ? "Võrdle kandeid alusdokumentidega." : "Kontrolli ettemakseid, tagastusi ja tasaarvestusi.",
    });
  }
  for (const group of debts.values()) findings.push({
    ...balanceSummary(group, date), code: "accountable_person_debt", level: "info",
    message: "Aruandva isiku kreeditsaldo võib olla võlg ettevõtte eest tasutud kulude eest.",
    action: "Võrdle saldot kuluaruannete ja hüvitistega.",
  });
  if (residuals.length) findings.push({
    ...balanceSummary(residuals, date), code: "unchanged_residuals", level: "info",
    message: "Väikesed algsaldod jäid aasta jooksul muutmata.",
    action: "Võrdle jääke eelmise aasta aruandega.",
  });
  return findings;
}

// Standard-number fallbacks alone cannot establish the roles of a custom chart.
function resultAccountsKnown(chart: Map<number, Account>, ids: FinancialPeriodAccounts, data: YearLedger) {
  const unique = (role: RegExp) => data.accounts.filter(a => a.is_valid !== false && role.test(a.name_est)).length === 1;
  const summary = chart.get(ids.calculatedResult);
  const current = chart.get(ids.currentYearProfit);
  const retained = chart.get(ids.retainedEarnings);
  const override = data.profitAccountRule === ids.currentYearProfit ||
    (data.closeAccounts && ids.currentYearProfit !== resolveCloseAccounts(data.accounts).currentYearProfit);
  return summary && income(summary) && unique(CALCULATED_RESULT_NAME) && CALCULATED_RESULT_NAME.test(summary.name_est) &&
    current?.account_type_est === "Omakapital" && current.id !== retained?.id &&
    (override || unique(CURRENT_YEAR_PROFIT_NAME) && CURRENT_YEAR_PROFIT_NAME.test(current.name_est)) &&
    retained?.account_type_est === "Omakapital" && unique(RETAINED_EARNINGS_NAME) && RETAINED_EARNINGS_NAME.test(retained.name_est);
}

function checkResult(
  data: YearLedger, ids: FinancialPeriodAccounts, rows: Journal[], expected: number, residualCents: number, priorOpenCents: number,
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
  const rules = transferRules(data, ids);
  const premature = rows.filter(j => j.effective_date <= period.to && !isOpeningBalanceJournal(j) &&
    j.document_number === rules.namedTransfer && isRetainedTransferShape(j, ids));
  const residual = (residualCents - toCents(netCredit(premature, ids.currentYearProfit))) / 100;
  const latePrior = rows.filter(rules.latePrior);
  // A single closing date can sweep up prior open P&L. A prior amount
  // already closed into equity cannot explain an extra close.
  if (!uncertain && entries.length && priorOpenCents !== 0 &&
      toCents(booked) - toCents(expected) === priorOpenCents && entries.every(j => j.effective_date === period.to)) {
    return [{
      code: "closing_result_mismatch", level: "question", date: period.to,
      message: "Lõpetamiskannete summa vastab aasta tulemusele koos varasema lõpetamata jäägiga.",
      question: "Kas sama kuupäevaga kanti üle mitme aasta tulemus?",
      action: "Võrdle kandeid mõlema aasta aruandega.",
      amounts: { expected, booked, prior_open: priorOpenCents / 100 },
      account_ids: [ids.calculatedResult, ids.currentYearProfit], journal_ids: journalIds(entries), ...causes(entries),
    }];
  }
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
      ...causes([...entries, ...ambiguousLegacy, ...existing.misdatedResult, ...laterCorrection]),
    });
    return findings;
  }

  const transfers = rows.filter(rules.current);
  const transferred = -netCredit(transfers, ids.currentYearProfit);
  if (transfers.length && (premature.length || transferred !== expected || !entries.length || transfers.some(j => !isRetainedTransferShape(j, ids)))) {
    findings.push({
      code: "transfer_mismatch", level: "question", account_ids, amounts: { expected, transferred },
      journal_ids: journalIds([...entries, ...transfers]), ...causes(transfers),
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
  const rows = data.journals.filter(j => j.registered && !j.is_deleted && j.effective_date <= data.asOf)
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date));
  const ids = data.closeAccounts ?? resolveCloseAccounts(accounts, undefined, data.profitAccountRule);
  const chart = new Map(accounts.map(a => [a.id, a]));
  const rules = new Map<number, ReturnType<typeof balanceRule>>(accounts.map(a => [a.id, balanceRule(a)]));
  const findings: Finding[] = [];
  const gaps: string[] = [];
  const positions = new Map<string, Position>();
  const holders = holderAccounts(data, rows, rules);
  const imbalances: Journal[] = [];
  const totals = { Varad: 0, Kohustused: 0, Omakapital: 0, Tulud: 0, Kulud: 0 };
  let profit = 0, current = 0, priorOpen = 0;
  let unknown: Journal | undefined;
  for (const journal of rows) {
    const after = journal.effective_date > end;
    // Coverage has already blocked unvalued later entries that could
    // settle a monitored balance or transfer the result.
    if (after && data.invalidEur?.has(journal.id!)) continue;
    const opening = isOpeningBalanceJournal(journal);
    if (opening && !after && journal.effective_date > period.from) {
      gaps.push(`Algbilansi kanne ${journal.id ?? "(ID puudub)"} on hilisem kui aasta algus. Kogu aasta tulemust ei saa võrrelda.`);
    }
    const movement = !opening && journal.effective_date >= period.from &&
      !isYearEndClosingJournal(journal, data.year, ids.currentYearProfit, ids.profitAndLoss);
    let debit = 0, credit = 0;
    let signature: string | undefined;
    const changed = new Set<Position>();
    for (const p of journal.postings) {
      if (p.is_deleted) continue;
      const rule = rules.get(p.accounts_id);
      if (after && !rule) continue;
      const cents = toCents(verifiedPostingEurAmount(p, journal));
      if (p.type === "D") debit += cents;
      else credit += cents;
      const signed = p.type === "D" ? cents : -cents;
      const a = chart.get(p.accounts_id);
      if (!a || !Object.hasOwn(totals, a.account_type_est)) {
        if (!after) unknown ??= journal;
        continue;
      }
      if (!after) {
        totals[a.account_type_est as keyof typeof totals] += signed;
        if (p.accounts_id === ids.currentYearProfit) current -= signed;
        if (movement && ids.profitAndLoss.has(p.accounts_id)) profit -= signed;
        if ((opening || journal.effective_date < period.from) && income(a)) priorOpen -= signed;
      }
      if (!rule) continue;
      const dimension = holders.dimensions.has(a.id) ? p.accounts_dimensions_id ?? undefined : undefined;
      const client = holders.clients.has(a.id) ? journal.clients_id ?? undefined : undefined;
      const key = a.id + "/" + dimension + "/" + client;
      const pos: Position = positions.get(key) ?? { account: a, dimension, client, rule, debit: 0, later: 0, linked: 0,
        changed: false, cleared: false, costDebt: 0, journals: new Set<number>(), reversals: new Set<string>() };
      const anonymous = client == null && dimension == null;
      if (anonymous) signature ??= postingSignature(journal, after ? -1 : 1);
      if (after) {
        pos.later += signed;
        if (!opening && ((signature && pos.reversals.has(signature)) ||
            (journal.parent_id != null && pos.journals.has(journal.parent_id)))) {
          pos.linked += signed;
        }
        if (!opening) changed.add(pos);
      } else {
        pos.debit += signed;
        if (!opening && journal.effective_date >= period.from && signed) pos.changed = true;
        if (accountable.test(nameOf(a))) {
          // A partial reimbursement can cover other credits first. Keep
          // the maximum cost debt still possible, resetting it at zero.
          const cost = journal.operation_type === "PURCHASE_INVOICE" || journal.postings.some(line => {
            const counter = chart.get(line.accounts_id);
            return !line.is_deleted && line.type === "D" && line.accounts_id !== a.id &&
              (counter?.account_type_est === "Kulud" || counter?.account_type_est === "Kohustused" || counter?.is_fixed_asset);
          });
          if (cost && signed < 0) pos.costDebt -= signed;
          pos.costDebt = Math.max(0, Math.min(-pos.debit, pos.costDebt));
        }
        if (signature) pos.reversals.add(signature);
        if (journal.id != null) pos.journals.add(journal.id);
      }
      positions.set(key, pos);
    }
    for (const pos of changed) {
      if (pos.debit + pos.linked === 0 || (canSettleByTotal(pos) && pos.debit + pos.later === 0)) pos.cleared = true;
    }
    if (after || debit === credit) continue;
    imbalances.push(journal);
    findings.push({
      code: opening ? "opening_imbalance" : "journal_imbalance", level: "error", date: journal.effective_date,
      message: opening ? "Algbilansi deebet ja kreedit ei võrdu." : "Kinnitatud kande deebet ja kreedit ei võrdu.",
      action: "Kontrolli kande ridu ja eurosummasid e-arveldajas.",
      amounts: { debit: debit / 100, credit: credit / 100, difference: (debit - credit) / 100 },
      journal_ids: journalIds([journal]), ...causes([journal]),
    });
  }
  if (unknown) gaps.push(`Kande ${unknown.id ?? "(ID puudub)"} kõigi kontode liigid pole teada. Bilanssi ja tulemust ei saa võrrelda.`);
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
    journal_ids: journalIds(imbalances), ...causes(imbalances),
  });
  if (end < period.to) gaps.push("Majandusaasta pole veel lõppenud. Lõpetamiskandeid ei kontrollitud.");
  if (data.profitRuleGap) gaps.push(data.profitRuleGap);
  if (!resultAccountsKnown(chart, ids, data)) gaps.push("Tulemuse ja selle edasikandmise kontosid ei saanud kindlalt tuvastada.");
  if (findings.length) gaps.push("Tasakaalust väljas kannete tõttu jäi aasta tulemuse kontroll pooleli.");
  if (!gaps.length) {
    findings.push(...checkResult(data, ids, rows, profit / 100, current + openProfit - profit, priorOpen));
  }
  const assetsCents = unknown || difference !== 0 ? null : totals.Varad;
  gaps.push(...holders.gaps);
  findings.push(...balanceQuestions([...positions.values()], end, assetsCents));
  return { findings, gaps, assets: assetsCents == null ? null : assetsCents / 100,
    ...(holders.gapClientIds.length ? { gapClientIds: holders.gapClientIds } : {}) };
}
