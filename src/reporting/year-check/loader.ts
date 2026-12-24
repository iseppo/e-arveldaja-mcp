import { readCurrentYearProfitAccountRule } from "../../accounting-rules.js";
import { JournalDetailLimitError } from "../../api/journals.api.js";
import { cachedCompanyVatStatus } from "../../company-vat-status.js";
import { ConnectionSwitchInterruptedError } from "../../connection-safety.js";
import { resolveFinancialPeriod } from "../../financial-period.js";
import { todayInTallinn } from "../../local-date.js";
import { openingFromApi } from "../../opening-balance-journal.js";
import { isSetupModeError } from "../../server/setup-mode.js";
import { isStrictDate } from "../../strict-date.js";
import { readStatementBalances } from "../../statement-balance-store.js";
import type { ApiContext } from "../../tools/crud-tools.js";
import type { Account, Journal, PurchaseInvoice } from "../../types/api.js";
import { resolveCloseAccounts } from "../../year-end-closing-journal.js";
import { detailGetLimit, purchaseDetailLimit, runYearCheck, unavailable, type YearCheckResult } from "./report.js";
import type { ApprovedFigures, LegalForm, VatPeriod } from "./types.js";

export interface YearCheckOptions {
  year: number;
  period?: { from?: string; to?: string };
  approved?: ApprovedFigures;
  vatHistory?: VatPeriod[];
  assetThreshold?: number;
}

async function savedPeriod(api: ApiContext, asOf: string): Promise<VatPeriod[] | undefined> {
  const info = await read(() => api.readonly.getVatInfo());
  if (!info || !Object.hasOwn(info, "vat_number") ||
    (info.vat_number != null && typeof info.vat_number !== "string")) return;
  const state = cachedCompanyVatStatus(info, new Date(), "readOnly");
  if (state.status === "unknown" || state.lookup?.stale || !state.effective_from ||
    !isStrictDate(state.effective_from) || state.effective_from > asOf) return;
  return [{ from: state.effective_from, to: asOf, status: state.status }];
}

/** Supplement list headers only with matching line evidence. The separate
 * purchase budget cannot starve the journal reads needed by every check. */
async function purchaseDetails(api: ApiContext, purchases: PurchaseInvoice[] | null, start: string, end: string) {
  if (!purchases) return;
  const pending = purchases.filter(i => !i.is_deleted && i.status === "CONFIRMED" && !i.items?.length &&
    i.journal_date >= start && i.journal_date <= end)
    .sort((a,b) => Math.abs(b.base_net_price ?? b.net_price ?? 0) - Math.abs(a.base_net_price ?? a.net_price ?? 0))
    .slice(0, purchaseDetailLimit);
  for (let n = 0; n < pending.length; n += 5) {
    await Promise.all(pending.slice(n, n+5).map(async i => {
      const detail = await read(() => api.purchaseInvoices.get(i.id!));
      if (!detail || detail.is_deleted || !Array.isArray(detail.items) || !detail.items.length ||
        !detail.items.every(item => item && typeof item === "object")) return;
      const fields = ["id","clients_id","number","status","create_date","journal_date","cl_currencies_id","net_price","gross_price"] as const;
      if (!fields.every(key => i[key] === detail[key])) return;
      i.items = detail.items;
      if (Array.isArray(detail.transactions)) i.transactions = [...new Set([...(i.transactions ?? []), ...detail.transactions])];
      i.paid_in_cash ??= detail.paid_in_cash;
      i.cash_payment_date ??= detail.cash_payment_date;
    }));
  }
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
  for (const j of journals) {
    if (j.is_deleted) continue;
    if (typeof j.registered !== "boolean" || !isStrictDate(j.effective_date) ||
      (j.clients_id != null && !validId(j.clients_id)) || (j.operations_id != null && !Number.isSafeInteger(j.operations_id))) {
      return `Kande ${j.id} olek, kuupäev või viide on puudulik.`;
    }
    if (!j.registered) continue;
    if (!Array.isArray(j.postings) || !j.postings.some(p => !p.is_deleted)) return `Kinnitatud kande ${j.id} read puuduvad.`;
    for (const p of j.postings) {
      if (p.is_deleted) continue;
      const a = chart.get(p.accounts_id);
      if (!a || !["Varad", "Kohustused", "Omakapital", "Tulud", "Kulud"].includes(a.account_type_est) ||
        !["D", "C"].includes(a.balance_type) || (p.accounts_dimensions_id != null && !validId(p.accounts_dimensions_id))) {
        return `Kande ${j.id} kontot, konto liiki või alamkontot ei saanud määrata.`;
      }
      if (p.type !== "D" && p.type !== "C") return `Kande ${j.id} real ei ole deebet ega kreedit teada.`;
    }
  }
}

/** The shared reader fills in missing postings only when the list omits them. */
export async function loadYearCheck(api: ApiContext, input: YearCheckOptions, enableSales: boolean,
  asOf = todayInTallinn()): Promise<YearCheckResult> {
  const { year } = input;
  let journalGap: string | undefined;
  const [accounts, rows, dimensions, clients, info, sales, purchases, transactions, banks] = await Promise.all([
    read(() => api.readonly.getAccounts()),
    // As in document-audit, use the regular list. A changed attachment may
    // not be returned by an incremental modified_since refresh.
    read(() => api.journals.listAllWithPostings(undefined, { maxDetailReads: detailGetLimit })
      .catch(error => {
        if (error instanceof JournalDetailLimitError) {
          journalGap = `Kanderidade lugemiseks kuluks ${error.needed} lisapäringut. Piir on ${error.limit}.`;
        }
        throw error;
      })),
    read(() => api.readonly.getAccountDimensions()), read(() => api.clients.listAll()),
    read(() => api.readonly.getInvoiceInfo()), enableSales ? read(() => api.saleInvoices.listAll()) : null,
    read(() => api.purchaseInvoices.listAll()), read(() => api.transactions.listAll()),
    read(() => api.readonly.getBankAccounts()),
  ]);
  const chart = ordered(accounts);
  const all = ordered(rows);
  if (!all && Array.isArray(rows)) {
    const ids = new Set<number>();
    for (const j of rows) {
      if (!validId(j?.id)) continue;
      if (ids.has(j.id)) return unavailable(year, asOf, `Kanne ${j.id} kordub pearaamatus.`);
      ids.add(j.id);
    }
  }
  if (!chart?.length || !all) return unavailable(year, asOf, journalGap ?? "Kontoplaani või pearaamatut ei saanud täielikult lugeda.");
  const openings = all.filter(j => j.operation_type === "INITIAL");
  const live = openings.filter(j => !j.is_deleted);
  const valid = live.filter(j => j.registered && j.postings?.some(p => !p.is_deleted));
  let opening;
  try {
    opening = openingFromApi(live.length > 1 ? live : valid)?.journal;
  } catch {
    return unavailable(year, asOf, `Algbilansi kandeid ei saanud kontrollida (${live.map(j => j.id).join(", ")}).`);
  }
  const ignored = opening ? undefined : live[0] ?? openings[0];
  const incompleteOpening = ignored ? { journalId: ignored.id!,
    accounts: (ignored.postings ?? []).filter(p => !p.is_deleted).map(p => p.accounts_id) } : undefined;
  const throughToday = all.filter(j => (j.operation_type !== "INITIAL" || j === opening) &&
    (!isStrictDate(j.effective_date) || j.effective_date <= asOf));
  const reason = ledgerGap(chart, throughToday);
  if (reason) return unavailable(year, asOf, reason);
  const journals = throughToday.filter(j => !j.is_deleted)
    .map(j => ({ ...j, postings: (j.postings ?? []).filter(p => !p.is_deleted) }))
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date) || a.id! - b.id!);
  let profitAccountRule: number | undefined, profitRuleGap: string | undefined;
  try {
    const saved = readCurrentYearProfitAccountRule();
    if (saved !== undefined && !chart.some(a => a.id === saved && a.is_valid !== false && a.account_type_est === "Omakapital")) {
      profitRuleGap = "Salvestatud reegli aruandeaasta kasumi kontot ei leidnud aktiivsete omakapitali kontode hulgast.";
    } else profitAccountRule = saved;
  } catch {
    profitRuleGap = "Aruandeaasta kasumi konto reeglit ei saanud lugeda.";
  }
  const closeAccounts = resolveCloseAccounts(chart, undefined, profitAccountRule);
  let period;
  try {
    period = resolveFinancialPeriod({ year, journals, accounts: closeAccounts,
      periodStart: input.period?.from, periodEnd: input.period?.to });
  } catch {
    return unavailable(year, asOf, "Majandusaasta piire ei saanud määrata. Kontrolli algus- ja lõppkuupäeva ning lõpetamiskandeid.");
  }
  if (period.from > asOf) return unavailable(year, asOf, "Majandusaasta ei ole alanud.");
  const end = asOf < period.to ? asOf : period.to;
  if (!journals.some(j => j.registered && j.effective_date <= end) || (opening && opening.effective_date > end)) {
    return unavailable(year, asOf, "Perioodi lõpuks puudusid kinnitatud kanded või algbilanss oli hilisem." +
      (ignored || opening ? ` Algbilansi kanne ${(ignored ?? opening)!.id}.` : ""));
  }
  let statements, statementGap;
  try {
    statements = readStatementBalances("readOnly");
  } catch {
    statementGap = "Salvestatud pangaväljavõtete lõppsaldosid ei saanud lugeda.";
  }
  const invoices = ordered(purchases)?.map(i => ({ ...i })) ?? null;
  const [vatHistory] = await Promise.all([
    input.vatHistory ?? savedPeriod(api, asOf),
    purchaseDetails(api, invoices, period.from.slice(0, 4) + "-01-01", end),
  ]);
  return runYearCheck({
    vatHistory, assetThreshold: input.assetThreshold,
    statements, statementGap, bankAccounts: banks,
    year, period, incompleteOpening, closeAccounts, profitAccountRule, profitRuleGap, asOf, end, salesDisabled: !enableSales,
    legalForm: form(info?.invoice_company_name), approved: input.approved, accounts: chart, journals,
    sales: ordered(sales), purchases: invoices, transactions: ordered(transactions),
    dimensions: ordered(dimensions), clients: ordered(clients),
  });
}
