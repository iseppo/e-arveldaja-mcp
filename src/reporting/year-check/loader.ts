import { verifiedPostingEurAmount } from "../../account-postings.js";
import { ConnectionSwitchInterruptedError } from "../../connection-safety.js";
import { resolveFinancialPeriod } from "../../financial-period.js";
import { todayInTallinn } from "../../local-date.js";
import { exactCents } from "../../money-cents.js";
import { openingFromApi } from "../../opening-balance-journal.js";
import { isSetupModeError } from "../../server/setup-mode.js";
import { isStrictDate } from "../../strict-date.js";
import type { ApiContext } from "../../tools/crud-tools.js";
import type { Account, Journal } from "../../types/api.js";
import { resolveCloseAccounts } from "../../year-end-closing-journal.js";
import { runYearCheck, unavailable, type YearCheckResult } from "./report.js";
import type { ApprovedFigures, LegalForm } from "./types.js";

export interface YearCheckOptions {
  year: number;
  period?: { from?: string; to?: string };
  approved?: ApprovedFigures;
}

function form(name?: string | null): LegalForm {
  if (typeof name !== "string") return "unknown";
  const forms = new Set<LegalForm>();
  for (const word of name.trim().toLowerCase().split(/\s+/)) {
    if (/^(oü|osaühing|o\.ü\.)$/.test(word)) forms.add("OU");
    if (/^(as|aktsiaselts)$/.test(word)) forms.add("AS");
    if (/^(mtü|mittetulundusühing|kü|korteriühistu|sa|sihtasutus)$/.test(word)) forms.add("nonprofit");
  }
  return forms.size === 1 ? [...forms][0] : "unknown";
}

async function read<T>(load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof ConnectionSwitchInterruptedError || isSetupModeError(error)) throw error;
    return null;
  }
}

function validId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

function ordered<T extends { id?: number }>(list: T[] | null): T[] | null {
  if (!Array.isArray(list) || list.some(x => !validId(x?.id)) || new Set(list.map(x => x.id)).size !== list.length) return null;
  return [...list].sort((a, b) => a.id! - b.id!);
}

function ledgerGap(accounts: Account[], journals: Journal[]): string | undefined {
  const chart = new Map(accounts.map(a => [a.id, a]));
  try {
    const opening = openingFromApi(journals);
    if (opening && (!opening.journal.registered || opening.journal.is_deleted || !opening.journal.postings?.some(p => !p.is_deleted))) {
      return "Algbilanss on kustutatud, tühi või kinnitamata.";
    }
  } catch {
    return "Algbilansi kanded on vigased või neid on mitu.";
  }
  let magnitude = 0;
  for (const j of journals) {
    if (j.is_deleted) continue;
    if (typeof j.registered !== "boolean" || !isStrictDate(j.effective_date) ||
      (j.clients_id != null && !validId(j.clients_id)) || (j.operations_id != null && !Number.isSafeInteger(j.operations_id))) {
      return "Kande olek, kuupäev või viide on puudulik.";
    }
    if (!j.registered) continue;
    if (!Array.isArray(j.postings) || !j.postings.some(p => !p.is_deleted)) return "Kinnitatud kande read puuduvad.";
    for (const p of j.postings) {
      if (p.is_deleted) continue;
      const a = chart.get(p.accounts_id);
      if (!a || !["Varad", "Kohustused", "Omakapital", "Tulud", "Kulud"].includes(a.account_type_est) ||
        !["D", "C"].includes(a.balance_type) || (p.accounts_dimensions_id != null && !validId(p.accounts_dimensions_id))) {
        return "Kande kontot, konto liiki või alamkontot ei saanud määrata.";
      }
      if (p.type !== "D" && p.type !== "C") return "Kande real ei ole deebet ega kreedit teada.";
      try {
        magnitude += Math.abs(exactCents(verifiedPostingEurAmount(p, j)));
        if (!Number.isSafeInteger(magnitude * 2)) return "Kannete summa on täpseks võrdluseks liiga suur.";
      } catch {
        return "Kande eurosummat ei saanud sendi täpsusega kontrollida.";
      }
    }
  }
}

/** Only complete list reads. In particular, do not use the posting enrichment
 * fallback (per-journal GETs), or trigger a local company-store migration. */
export async function loadYearCheck(api: ApiContext, input: YearCheckOptions, enableSales: boolean,
  asOf = todayInTallinn()): Promise<YearCheckResult> {
  const { year } = input;
  const [accounts, rows, dimensions, clients, info, sales, purchases, transactions] = await Promise.all([
    read(() => api.readonly.getAccounts()), read(() => api.journals.listAll()),
    read(() => api.readonly.getAccountDimensions()), read(() => api.clients.listAll()),
    read(() => api.readonly.getInvoiceInfo()), enableSales ? read(() => api.saleInvoices.listAll()) : null,
    read(() => api.purchaseInvoices.listAll()), read(() => api.transactions.listAll()),
  ]);
  const chart = ordered(accounts);
  const all = ordered(rows);
  if (!chart?.length || !all) return unavailable(year, asOf, "Kontoplaani või pearaamatut ei saanud täielikult lugeda.");
  const throughToday = all.filter(j => !isStrictDate(j.effective_date) || j.effective_date <= asOf);
  const reason = ledgerGap(chart, throughToday);
  if (reason) return unavailable(year, asOf, reason);
  const journals = throughToday.filter(j => !j.is_deleted)
    .map(j => ({ ...j, postings: (j.postings ?? []).filter(p => !p.is_deleted) }))
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date) || a.id! - b.id!);
  const closeAccounts = resolveCloseAccounts(chart);
  let period;
  try {
    period = resolveFinancialPeriod({ year, journals, accounts: closeAccounts,
      periodStart: input.period?.from, periodEnd: input.period?.to });
  } catch {
    return unavailable(year, asOf, "Majandusaasta piire ei saanud määrata. Kontrolli algus- ja lõppkuupäeva ning lõpetamiskandeid.");
  }
  if (period.from > asOf) return unavailable(year, asOf, "Majandusaasta ei ole alanud.");
  return runYearCheck({
    year, period, closeAccounts, asOf, end: asOf < period.to ? asOf : period.to,
    legalForm: form(info?.invoice_company_name), approved: input.approved, accounts: chart, journals,
    sales: ordered(sales), purchases: ordered(purchases), transactions: ordered(transactions),
    dimensions: ordered(dimensions), clients: ordered(clients),
  });
}
