import { gatherMonthEndScan } from "../../tools/financial-statements.js";
import { roundMoney } from "../../money.js";
import { checkClosing } from "./closing.js";
import { checkDividends } from "./dividends.js";
import { checkEquity } from "./equity.js";
import { checkInvoices } from "./invoices.js";
import type { CheckResult, CheckStatus, Finding, YearLedger } from "./types.js";

export const yearChecks = [
  { id: 5, name: "Tasumata arved", run: checkInvoices },
  { id: 7, name: "Majandusaasta lõpetamine", run: checkClosing },
  { id: 9, name: "Dividendid", run: checkDividends },
  { id: 11, name: "Omakapital", run: checkEquity },
] as const;

type CheckSummary = CheckStatus & { id: number; name: string; count: number; gaps: string[] };

function summarize(id: number, name: string, result: CheckResult): CheckSummary {
  const count = result.findings.length;
  const gaps = [...new Set(result.gaps)];
  const base = { id, name, count, gaps };
  if (count) return { ...base, status: "found" };
  if (gaps.length) return { ...base, status: "could_not_check", reason: gaps[0] };
  if (result.notApplicable) return { ...base, status: "not_applicable", reason: result.notApplicable };
  return { ...base, status: "clean" };
}

function draftCounts(data: YearLedger) {
  // The due lists use today's status, so use only the draft portion of the
  // shared month-end scan. Historical balances come from dated postings.
  const scan = gatherMonthEndScan({
    journals: data.journals, transactions: data.transactions ?? [],
    saleInvoices: data.sales?.filter(i => i.status === "PROJECT") ?? [],
    purchaseInvoices: data.purchases?.filter(i => i.status === "PROJECT") ?? [],
    dateFrom: data.period.from, dateTo: data.end,
  });
  return {
    journals: scan.unconfirmedJournals.length,
    transactions: data.transactions && scan.unconfirmedTransactions.length,
    sales: data.sales && scan.unconfirmedSales.length,
    purchases: data.purchases && scan.unconfirmedPurchases.length,
  };
}

export interface YearCheckResult {
  report: "year_check";
  year: number;
  period: YearLedger["period"] | null;
  as_of: string;
  checked_through: string | null;
  preliminary: boolean;
  legal_form: YearLedger["legalForm"];
  assets_eur: number | null;
  drafts: ReturnType<typeof draftCounts> | null;
  checks: CheckSummary[];
  findings: Finding[];
  outside_scope: string[];
}

// State the scope even on an empty ledger. A clean result covers only the
// listed checks and cannot establish the value of other material balances.
const outsideScope = [
  "Pank ja kassa, topeltkirjendused, makse saaja, kulude ja tulude periood ning alusdokumendid.",
  "Käibemaks, laenud, põhivara, töötasud, muud maksukohustised, varud ja ostude liigitus.",
  "Valuutade ja investeeringute ümberhindlus, kaardimaksed, toetused, andmete üleviimine ja arvete numeratsioon.",
];

export function unavailable(year: number, asOf: string, reason: string): YearCheckResult {
  return {
    report: "year_check", year, as_of: asOf, checked_through: null, preliminary: true, period: null,
    legal_form: "unknown", assets_eur: null, drafts: null, findings: [], outside_scope: outsideScope,
    checks: yearChecks.map(({ id, name }) => summarize(id, name, { findings: [], gaps: [reason] })),
  };
}

export function runYearCheck(data: YearLedger): YearCheckResult {
  const findings: Finding[] = [];
  const closing = checkClosing(data);
  const checks = yearChecks.map(({ id, name, run }) => {
    const result = run === checkClosing ? closing : run(data);
    for (const f of result.findings) {
      const a = f.amounts;
      const exposure = a?.outstanding ?? a?.excess ?? a?.difference ?? a?.unpaid ?? a?.debit_minus_credit ?? a?.amount;
      findings.push({ ...f, check_id: id, ...(closing.assets && closing.assets > 0 && exposure != null
        ? { percent_of_assets: roundMoney(100 * Math.abs(exposure) / closing.assets) } : {}) });
    }
    return summarize(id, name, result);
  });
  return {
    report: "year_check", year: data.year, period: data.period, as_of: data.asOf, checked_through: data.end,
    preliminary: data.end < data.period.to, legal_form: data.legalForm, drafts: draftCounts(data),
    assets_eur: closing.assets, checks, findings, outside_scope: outsideScope,
  };
}
