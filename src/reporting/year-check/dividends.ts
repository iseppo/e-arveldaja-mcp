import { CALCULATED_RESULT_NAME, CURRENT_YEAR_PROFIT_NAME, RETAINED_EARNINGS_NAME } from "../../account-resolution.js";
import { dividendCit, dividendToCents as cents, ledgerPositionAtReportEnd, resolveDividendRoles } from "../../dividend-capacity.js";
import { detectEmtaCitDoubleExpense, resolveEmtaCitAccounts, type EmtaCitAccounts } from "../../emta-cit-double-expense.js";
import { detectDividendShape } from "../../equity-journal-guard.js";
import { getCitRateForDate } from "../../estonian-tax-rules.js";
import { dayAfter, dayBefore } from "../../financial-period.js";
import type { Account, Journal, Posting } from "../../types/api.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

const signed = (p: Posting) => (p.type === "C" ? 1 : -1) * cents(p.base_amount ?? p.amount);
const ids = (journals: Journal[]) => journals.flatMap(j => j.id == null ? [] : [j.id]);
function causes(journals: Journal[]) {
  const links = ids([...new Set(journals)].filter(j => j.operation_type !== "INITIAL"));
  return links.length ? { cause_ids: links.map(id => `journal:${id}`) } : {};
}
const taxOn = (net: number, date: string) => cents(dividendCit(net / 100, getCitRateForDate(date)));

// Sum separately across rate changes. Tax may be rounded once on the
// total or independently for each partial payment.
function taxBase() {
  const amounts = new Map<string, { amount: number; date: string }>();
  return {
    add(amount: number, date: string) {
      const rate = getCitRateForDate(date).formatted;
      amounts.set(rate, { date, amount: (amounts.get(rate)?.amount ?? 0) + amount });
    },
    tax: () => [...amounts.values()].reduce((sum, row) => sum + taxOn(row.amount, row.date), 0),
  };
}

// The booking resolvers allow standard-number fallbacks. For a retrospective
// report a repurposed number alone is insufficient evidence of the role.
function taxAccounts(chart: Account[]): EmtaCitAccounts {
  const resolved = resolveEmtaCitAccounts(chart);
  const select = (role: keyof EmtaCitAccounts, evidence: RegExp, alternative: RegExp) => chart
    .filter(a => a.account_type_est === (role === "jtmExpense" ? "Kulud" : "Kohustused") &&
      ((resolved[role].includes(a.id) && evidence.test(a.name_est)) || alternative.test(a.name_est)))
    .map(a => a.id).sort((a, b) => a - b);
  return {
    dividendPayable: select("dividendPayable", /dividend(?!i?(?:de)? ?(?:tulu)?maks)/i, /^dividendi(?:de)? ?v[õo]l(?:g|ad|gnevus)$/i),
    citLiability: select("citLiability", /dividend.*tulumaksu (?:viit)?v[õo]lg/i, /^dividendi(?:de)? ?tulumaksu (?:viit)?v[õo]lg$/i),
    jtmExpense: select("jtmExpense", /mitteseotud kuludelt/i, /^jtm$/i),
  };
}

function dividendAccounts(data: YearLedger) {
  // The shared distribution guard recognises the reporting result by
  // name. Apply a valid saved role only to this private view of the chart.
  const chart = data.accounts.map(a => a.id === data.profitAccountRule && a.account_type_est === "Omakapital"
    ? { ...a, name_est: "Aruandeaasta kasum" } : a);
  const accounts = taxAccounts(chart);
  const retained = new Set(chart.filter(a => a.account_type_est === "Omakapital" &&
    (RETAINED_EARNINGS_NAME.test(a.name_est) || CURRENT_YEAR_PROFIT_NAME.test(a.name_est))).map(a => a.id));
  const expenses = new Set(chart.filter(a => a.account_type_est === "Kulud" &&
    /^(?:(?:dividendi(?:de)?|ettevõtte) ?)?tulumaks(?:ukulu| dividendidelt)?(?: \(vana\))?$/i.test(a.name_est)).map(a => a.id));
  const loans = new Set(chart.filter(a => a.account_type_est === "Kohustused" && /laen/i.test(a.name_est)).map(a => a.id));
  const development = new Set(chart.filter(a => a.account_type_est === "Varad" &&
    /arendus(?:kulu|väljaminek)|development costs/i.test(a.name_est + " " + a.name_eng)).map(a => a.id));
  const roles = resolveDividendRoles(chart);
  roles.eq = new Set([...retained, ...chart.filter(a => CALCULATED_RESULT_NAME.test(a.name_est)).map(a => a.id)]);
  return { chart, accounts, retained, expenses, loans, development, roles };
}

/** Later tax/correction entries and earlier profit figures matter only
 * when there is a distribution or tax event to investigate in this period. */
export function hasDividendActivity(data: YearLedger) {
  const { accounts, retained } = dividendAccounts(data);
  const taxOrDebt = new Set([...accounts.dividendPayable, ...accounts.citLiability, ...accounts.jtmExpense]);
  return data.journals.some(j => j.registered && !j.is_deleted && j.operation_type !== "INITIAL" &&
    j.effective_date >= data.period.from && j.effective_date <= data.end && j.postings.some(p => !p.is_deleted &&
      (taxOrDebt.has(p.accounts_id) || (retained.has(p.accounts_id) && p.type === "D" && /dividend/i.test(j.title ?? "")))));
}

export function dividendAccountIds(data: YearLedger, date: string, opening = false): Set<number> {
  if (data.legalForm === "nonprofit") return new Set();
  const { accounts, retained, expenses, loans, development, roles } = dividendAccounts(data);
  const relevant = new Set([...retained, ...accounts.dividendPayable, ...accounts.citLiability, ...accounts.jtmExpense, ...expenses]);
  if (date <= data.end) for (const id of development) relevant.add(id);
  if (date >= data.period.from && date <= data.end) for (const id of loans) relevant.add(id);
  if (date < data.period.from || (date === data.period.from && opening)) {
    for (const id of [...roles.eq, ...roles.pl]) relevant.add(id);
  }
  return relevant;
}

/** Match the entire opposite entry, including dimensions, never just a repeated
 * amount. An opening or a draft cannot cancel a distribution. Keep the cut-off
 * intact when the opposite entry is in a later financial year. */
function removeReversals(data: YearLedger, relevant: Set<number>) {
  const pending = new Map<string, Journal[]>();
  const cancelled = new Set<Journal>();
  const later = new Map<Journal, Journal>();
  for (const j of data.journals) {
    if (!j.registered || j.is_deleted || j.operation_type === "INITIAL" || j.effective_date > data.asOf || data.invalidEur?.has(j.id!) ||
      !j.postings.some(p => relevant.has(p.accounts_id))) continue;
    const signature = (sign: number) => JSON.stringify([
      j.effective_date < data.period.from, j.clients_id, j.subclients_id,
      j.postings.filter(p => !p.is_deleted).map(p =>
        [p.accounts_id, p.accounts_dimensions_id, sign * signed(p)]).sort(),
    ]);
    const opposite = pending.get(signature(-1))?.pop();
    if (j.effective_date > data.end) {
      if (opposite) later.set(opposite, j);
    } else if (opposite) {
      cancelled.add(j);
      cancelled.add(opposite);
    } else {
      const key = signature(1);
      const list = pending.get(key) ?? [];
      list.push(j);
      pending.set(key, list);
    }
  }
  return { journals: data.journals.filter(j => !j.is_deleted && j.effective_date <= data.asOf && !cancelled.has(j)), later };
}

function emtaFindings(data: YearLedger, journals: Journal[], accounts: EmtaCitAccounts, incomeTaxExpenses: Set<number>): Finding[] {
  const input = { journals, accounts, incomeTaxExpenses };
  const matches = detectEmtaCitDoubleExpense({
    ...input, dateFrom: data.period.from, dateTo: data.end, checkCorrectionPeriod: true,
  });
  // A payment just before closing can have its EMTA charge after closing.
  // Do not import unrelated activity or move the original balance-sheet date.
  if (data.asOf > data.end) {
    const inYear = new Set(ids(journals.filter(j => j.effective_date >= data.period.from && j.effective_date <= data.end)));
    const later = detectEmtaCitDoubleExpense({ ...input, dateFrom: dayAfter(data.end), dateTo: data.asOf });
    matches.push(...later.filter(f => f.dividend_payout_journal_ids.some(id => inYear.has(id))));
  }
  return matches.map(f => {
    const correction = f.outside_correction?.id ?? f.correction_draft_id;
    const corrected = f.confidence === "correction_outside_period" || f.confidence === "correction_pending_registration";
    return {
      code: corrected ? "dividend_tax_correction" : "dividend_tax_double",
      level: "question", date: f.emta_date,
      ...(f.emta_journal_id != null ? { cause_ids: [`journal:${f.emta_journal_id}`] } : {}),
      journal_ids: [...f.dividend_tax_journal_ids, ...f.dividend_payout_journal_ids,
        f.emta_journal_id, correction].filter((n): n is number => n != null).sort((a, b) => a - b),
      account_ids: [f.jtm_expense_account, ...(f.ambiguous_liability_accounts ?? [f.cit_liability_account])],
      amounts: { amount: f.amount, open_tax: f.open_liability_credit },
      question: corrected ? "Kas paranduse kuupäev on õige?" : "Kas EMTA kanne puudutas neid dividende?",
      message: corrected
        ? f.outside_correction ? "Tulumaksu parandus jääb kontrollitavast perioodist välja." : "Tulumaksu parandus on veel kinnitamata."
        : "EMTA kandega läks tulumaks kulusse. Sama summa võib olla juba dividendide tulumaksuna kirjendatud.",
      action: corrected ? "Kontrolli olemasoleva paranduse kuupäeva ja olekut. Ära kirjenda seda uuesti."
        : "Võrdle TSD lisa 7 ja maksuvõla kandeid. Selgita, kas EMTA kanne puudutas neid dividende.",
    };
  });
}

function capacity(data: YearLedger, journals: Journal[], decisions: Journal[], net: number, tax: number,
  roles: ReturnType<typeof resolveDividendRoles>, gaps: string[]): Finding | undefined {
  const cutoff = dayBefore(data.period.from);
  const approved = data.approved?.reportEnd === cutoff ? data.approved : undefined;
  if (data.profitRuleGap) gaps.push(data.profitRuleGap);
  const lateOpening = journals.find(j => j.registered && j.operation_type === "INITIAL" &&
    j.effective_date > data.period.from && j.effective_date <= data.end);
  const openingKnown = !data.profitRuleGap && !lateOpening && journals.some(j => j.registered && (j.effective_date <= cutoff ||
    (j.operation_type === "INITIAL" && j.effective_date === data.period.from)));
  if (!openingKnown) gaps.push("Jaotamata kasumi algsaldo pole usaldusväärselt teada." +
    (lateOpening?.id == null ? "" : ` Algbilansi kanne ${lateOpening.id} on aasta algusest hilisem.`));
  if (!approved) gaps.push(`Kinnitatud aruande andmed seisuga ${cutoff} puuduvad. Jaotamise piire ei saanud selle aruande järgi kontrollida.`);
  if (data.legalForm === "unknown") gaps.push("Õiguslik vorm on teadmata. Kasumi jaotamise reeglite kohaldatavus vajab kinnitust.");
  if (!approved && !openingKnown) return;

  // The write-time capacity guard deliberately reserves drafts and every
  // later equity reduction. Here we compare only booked net decisions, with
  // reversals removed, and use the actual reported floor when available.
  const opening = cents(ledgerPositionAtReportEnd(journals, roles, cutoff));
  const amounts: Record<string, number> = { net_dividends: net / 100 };
  if (openingKnown) amounts.opening_profit = opening / 100;
  let limit = opening;
  if (approved) {
    const profit = cents(approved.retainedEarnings) + cents(approved.profitForYear);
    const headroom = cents(approved.netAssets) - cents(approved.shareCapital) - cents(approved.restrictedReserves);
    amounts.approved_profit = profit / 100;
    amounts.approved_headroom = headroom / 100;
    if (openingKnown && profit !== opening) gaps.push("Kinnitatud aruande kasum ja pearaamatu algseis erinevad. Võrdle neid enne otsuse hindamist.");
    limit = Math.min(profit, headroom);
    if (net <= limit && net + tax > headroom) return {
      code: "dividend_gross_capacity", level: "info", journal_ids: ids(decisions), ...causes(decisions),
      amounts: { ...amounts, gross: (net + tax) / 100, excess: (net + tax - headroom) / 100 },
      message: "Netodividendid mahuvad kinnitatud aruande järgi arvutatud piiridesse. Koos tavamääraga tulumaksuga jääks netovara alla nõutud piiri.",
      action: "Arvesta ettevaatuse mõttes ka tulumaksu mõju netovarale. Kontrolli, kas kehtis maksuvabastus.",
    };
  }
  if (net <= Math.max(0, limit)) return;
  amounts.excess = (net - Math.max(0, limit)) / 100;
  return {
    code: "dividend_capacity", level: "question", amounts, journal_ids: ids(decisions), ...causes(decisions),
    question: "Kui palju lubas viimane kinnitatud aruanne kasumit jaotada?",
    message: approved
      ? "Kirjendatud netodividendid ületavad kinnitatud aruande järgi arvutatud piiri."
      : "Kirjendatud netodividendid ületavad pearaamatu järgi aasta alguses jaotamata kasumi summat.",
    action: "Võrdle kasumi jaotamise otsuseid ja viimast kinnitatud aruannet. Kontrolli ka piiratud kasutusega reserve.",
  };
}

export function checkDividends(data: YearLedger): CheckResult {
  if (data.legalForm === "nonprofit") return { findings: [], notApplicable: "Sellele õiguslikule vormile dividendikontroll ei kohaldu." };
  const { accounts, chart, retained, expenses, loans, development, roles } = dividendAccounts(data);
  const { journals, later } = removeReversals(data,
    new Set([...retained, ...accounts.dividendPayable, ...accounts.citLiability, ...accounts.jtmExpense]));
  const gaps: string[] = [];
  const decisions: Journal[] = [], payouts: Journal[] = [], accruals: Journal[] = [];
  const laterAccruals: { journal: Journal; tax: number }[] = [];
  const findings = emtaFindings(data, journals, accounts, expenses);
  const declared = taxBase(), taxable = taxBase();
  let developmentBalance = 0, developmentAtDecision = 0;
  const outstanding: { amount: number; journal: Journal }[] = [];
  const earlyPayments: { amount: number; journal: Journal }[] = [];
  let firstOutstanding = 0;
  function settle(remaining: number) {
    while (remaining && firstOutstanding < outstanding.length) {
      const d = outstanding[firstOutstanding]!;
      const used = Math.min(remaining, d.amount);
      d.amount -= used;
      remaining -= used;
      if (!d.amount) firstOutstanding++;
    }
    return remaining;
  }
  let net = 0, paid = 0, converted = 0, booked = 0, expected = 0;
  let carriedDebt = 0, carriedTax = 0, previousTax = 0;
  const uncertain: Journal[] = [];
  // Journal ids establish neither the order of same-day events nor the
  // identity of the beneficiary. Settle the aggregate debt after decisions.
  const order = (j: Journal) => j.operation_type === "INITIAL" ? 0 :
    j.postings.reduce((n, p) => !p.is_deleted && accounts.dividendPayable.includes(p.accounts_id) ? n + signed(p) : n, 0) < 0 ? 2 : 1;
  journals.sort((a, b) => a.effective_date.localeCompare(b.effective_date) || order(a) - order(b));
  for (const j of journals) {
    if (!j.registered) continue;
    const posts = j.postings.filter(p => !p.is_deleted);
    const balance = (accounts: readonly number[]) =>
      posts.reduce((n, p) => accounts.includes(p.accounts_id) ? n + signed(p) : n, 0);
    const payable = balance(accounts.dividendPayable);
    const liability = balance(accounts.citLiability);
    developmentBalance -= posts.reduce((n, p) => development.has(p.accounts_id) ? n + signed(p) : n, 0);
    const expense = -posts.reduce((n, p) => expenses.has(p.accounts_id) ? n + signed(p) : n, 0);
    const tax = liability === expense ? expense : 0;
    if (j.effective_date > data.end) {
      if (tax && j.operation_type !== "INITIAL") laterAccruals.push({ journal: j, tax });
      continue;
    }
    if (j.operation_type === "INITIAL" || j.effective_date < data.period.from) {
      // Only carry forward tax on an outstanding decision. A settlement
      // consumes the related accrual even when the tax was remitted later.
      carriedDebt += payable;
      carriedTax += j.operation_type === "INITIAL" ? liability : tax;
      if (payable < 0) carriedTax -= taxOn(-payable, j.effective_date);
      if (carriedDebt <= 0 && payable < 0) carriedTax = 0;
      continue;
    }
    if (tax) {
      booked += tax;
      accruals.push(j);
    }
    const shape = posts.some(p => retained.has(p.accounts_id) && signed(p) < 0)
      ? detectDividendShape(posts, chart, j.cl_currencies_id) : null;
    const decrease = shape ? cents(shape.netDecrease) : 0;
    const direct = decrease > 0 && payable === 0 && /dividend/i.test(j.title ?? "");
    if (payable < 0 && posts.reduce((n, p) => retained.has(p.accounts_id) ? n + signed(p) : n, 0) === -payable) {
      // Partial cancellation is a reduction of the decision, not a payment.
      const original = outstanding.find(d => d.amount >= -payable && d.journal.clients_id === j.clients_id);
      if (original) {
        original.amount += payable;
        net += payable;
        declared.add(payable, original.journal.effective_date);
        decisions.push(j);
      } else uncertain.push(j);
      continue;
    }
    if (decrease > 0 && (payable > 0 || direct)) {
      const amount = direct ? decrease : payable;
      if (amount !== decrease) uncertain.push(j);
      decisions.push(j);
      net += amount;
      declared.add(amount, j.effective_date);
      developmentAtDecision = Math.max(developmentAtDecision, developmentBalance);
      if (!direct) outstanding.push({ amount, journal: j });
    } else if (decrease > 0 || payable > 0) {
      uncertain.push(j);
    }
    if (payable < 0 || direct) {
      const amount = direct ? decrease : -payable;
      payouts.push(j);
      paid += amount;
      expected += taxOn(amount, j.effective_date);
      taxable.add(amount, j.effective_date);
      if (!direct) {
        const older = Math.min(amount, Math.max(0, carriedDebt));
        carriedDebt -= older;
        previousTax += taxOn(older, j.effective_date);
        const remaining = settle(amount - older);
        if (remaining) earlyPayments.push({ amount: remaining, journal: j });
      }
      converted += Math.min(amount, posts.reduce((s, p) => loans.has(p.accounts_id) ? s + Math.max(0, signed(p)) : s, 0));
    }
  }
  if (uncertain.length) gaps.push("Kasumi või dividendivõla muutust ei saanud üheselt siduda dividendide otsuse ega väljamaksega. " +
    `Kanded ${ids(uncertain).join(", ")}.`);
  if (net || paid) {
    if (!expenses.size || !accounts.citLiability.length) gaps.push("Dividendide tulumaksukulu või maksuvõla kontot ei saanud määrata.");
    if (!accounts.jtmExpense.length) gaps.push("EMTA tulumaksukulu kontot ei leidnud. Võimalik topeltkulu jäi kontrollimata.");
    if (net) {
      const limit = capacity(data, journals, decisions, net, declared.tax(), roles, gaps);
      if (limit) findings.push(limit);
      if (data.legalForm === "OU" && developmentAtDecision > 0) findings.push({
        code: "dividend_development", level: "question", journal_ids: ids(decisions), ...causes(decisions), account_ids: [...development],
        amounts: { development_costs: developmentAtDecision / 100 },
        message: "Dividendide otsuse ajal oli bilansis arendusväljaminekute jääk.",
        question: "Kui suur osa arenduskuludest oli otsuse ajal amortiseerimata?",
        action: "Vaata üle, kas kasutatavad reservid ja varasem jaotamata kasum katsid amortiseerimata arenduskulud.",
      });
    }
    const reversed = [...new Set([...decisions, ...payouts, ...accruals])].flatMap(j => later.has(j) ? [j, later.get(j)!] : []);
    if (reversed.length) findings.push({
      code: "dividend_reversed_later", level: "info", journal_ids: ids(reversed),
      message: "Pärast perioodi lõppu leiti vastupidine kanne.",
      action: "Kontrolli paranduse kuupäeva. Aasta lõpu arvud on näidatud enne parandust.",
    });
    findings.push({
      code: "dividend_decision", level: "question",
      ...causes([...decisions, ...payouts]),
      journal_ids: ids([...new Set([...decisions, ...payouts])]),
      amounts: { net_dividends: net / 100, payouts: paid / 100, converted_to_loan: converted / 100 },
      question: "Kas summad ja kuupäevad vastavad kasumi jaotamise otsusele?",
      message: converted ? "Dividendivõlg võis muutuda laenuks. Kokkuleppe korral loetakse see väljamakseks."
        : "Pearaamatu kannetest ei selgu, millise summa omanikud kinnitasid.",
      action: "Võrdle summasid ja kuupäevi kasumi jaotamise otsusega. Kontrolli ka sissemakseid ja arenduskulude jääki.",
    });

    // Early payments already incurred tax at the payment-date rate. Only
    // tax the remainder of decisions after all settlements and cancellations.
    const unmatched = earlyPayments.flatMap(p => settle(p.amount) ? [p.journal] : []);
    if (unmatched.length) gaps.push(`Osale väljamaksest ei leitud dividendivõla algsaldot ega otsuse kannet. Kanded ${ids(unmatched).join(", ")}.`);
    for (const d of outstanding) {
      expected += taxOn(d.amount, d.journal.effective_date);
      taxable.add(d.amount, d.journal.effective_date);
    }
    booked += Math.min(previousTax, Math.max(0, carriedTax));
    const combined = taxable.tax();
    const candidates = laterAccruals.filter(a => a.tax === expected - booked || a.tax === combined - booked);
    const shown = candidates.length ? candidates[0]!.tax + booked : combined || expected;
    if (Math.min(Math.abs(expected - booked), Math.abs(combined - booked)) > 1 ||
        (Math.max(expected, combined) > 0 && booked === 0)) findings.push({
      code: "dividend_tax", level: "question",
      ...causes([...decisions, ...payouts, ...accruals]),
      journal_ids: ids([...new Set([...decisions, ...payouts, ...accruals, ...candidates.map(c => c.journal)])]),
      amounts: { expected_tax: shown / 100, booked_tax: booked / 100,
        ...(candidates.length ? { later_tax_candidate: (shown - booked) / 100 } : {}) },
      message: candidates.length ? "Tulumaksu vahega sama suur maksukanne leidus hiljem, pärast perioodi lõppu."
        : "Tavamääraga arvutatud tulumaks erineb leitud maksukandest.",
      question: candidates.length ? "Kas hilisem maksukanne kuulub selle otsuse juurde?" : "Kas kehtis maksuvabastus või kirjendati maks mujal?",
      action: "Kontrolli maksuvabastust ja muid maksukandeid. Võrdle otsust ja väljamakseid TSD lisaga 7.",
    });
  }
  if (!findings.length && !gaps.length) {
    return { findings, notApplicable: "Kontrollitaval perioodil ei leitud dividendide jaotamist ega väljamakseid." };
  }
  return { findings, gaps };
}
