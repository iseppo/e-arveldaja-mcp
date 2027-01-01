import { randomUUID } from "node:crypto";
import { getBundleRecordIdentity, readCurrentYearProfitAccountRule } from "../../accounting-rules.js";
import { JournalDetailLimitError } from "../../api/journals.api.js";
import { cachedCompanyVatStatus } from "../../company-vat-status.js";
import { ConnectionSwitchInterruptedError } from "../../connection-safety.js";
import { resolveReportFinancialPeriod } from "../../financial-period.js";
import { todayInTallinn } from "../../local-date.js";
import { openingFromApi } from "../../opening-balance-journal.js";
import { isSetupModeError } from "../../server/setup-mode.js";
import { isStrictDate } from "../../strict-date.js";
import { readStatementBalances } from "../../statement-balance-store.js";
import type { ApiContext } from "../../tools/crud-tools.js";
import type { Account, Journal, Transaction } from "../../types/api.js";
import { resolveCloseAccounts } from "../../year-end-closing-journal.js";
import { detailGetLimit, fingerprint, purchaseDetailLimit, runYearCheck, unavailable, type YearCheckResult } from "./report.js";
import { attachAnnualReview, type AnnualReviewInput } from "../annual-review.js";
import { keptItems, paymentEvidence, paymentKey, recallDetail, rememberDetail, saveVerifiedDetails } from "../verified-details.js";
import { annualInvoiceBalances, matchingControlTransactions, mergeControlTransaction, offsetCandidates, verifiedOffsets } from "../invoice-cutoff.js";
import { detailCounts, mergeJournal, mergePurchase, purchaseWindows, updateStatus,
  type DetailCoverage, type DetailFailure, type DetailRows, type ReadSession } from "./detail-coverage.js";
import type { ApprovedFigures, LegalForm, VatPeriod, YearLedger } from "./types.js";
import { purchaseDetailPlan } from "./purchase-detail-plan.js";

export interface YearCheckOptions {
  annualReview?: AnnualReviewInput;
  coverage?: "sample" | "complete";
  coverageHandle?: string;
  coverageBatchSize?: number;
  readPage?: boolean;
  year: number;
  period?: { from?: string; to?: string };
  approved?: ApprovedFigures;
  vatHistory?: VatPeriod[];
  assetThreshold?: number;
}

async function savedPeriod(api: ApiContext, asOf: string, now?: Date) {
  const info = await read(() => api.readonly.getVatInfo());
  if (!info || !Object.hasOwn(info, "vat_number") ||
    (info.vat_number != null && typeof info.vat_number !== "string")) return;
  const state = cachedCompanyVatStatus(info, now, "readOnly");
  if (state.status === "unknown" || state.lookup?.stale || !state.effective_from ||
    !isStrictDate(state.effective_from) || state.effective_from > asOf) return;
  return { history: [{ from: state.effective_from, to: asOf, status: state.status }], ownerSetting: state.source === "setting" };
}

// Sessions store only previously fetched details, never owner inputs or list
// snapshots. A fresh header/rules fingerprint is required on every continuation.
const sessions = new Map<string, ReadSession>();
const maxSessionBytes = 32 * 1024 * 1024;
function startSession(source: string): ReadSession {
  const rows = <T>(): DetailRows<T> => ({ loaded: new Map(), failed: new Map() });
  // Process-local handles use monotonic elapsed time, independent of civil dates.
  return { fingerprint: source, handle: randomUUID(), expires: performance.now() + 30 * 60_000, bytes: 0,
    journals: rows(), purchases: rows(), sales: rows(), transactions: rows() };
}

async function fetchBatch<T extends { id?: number }>(session: ReadSession, state: DetailRows<T>, rows: T[],
  reads: DetailCoverage["detail_reads"], limit: number, get: (id: number) => Promise<T>,
  merge: (header: T, detail: T) => T | DetailFailure) {
  if (reads) limit = Math.min(limit, reads.total_limit - reads.attempted);
  // Give unattempted rows priority. A broken invoice cannot starve the next page.
  const unread = rows.filter(r => !state.loaded.has(r.id!));
  const pending = [...unread.filter(r => !state.failed.has(r.id!)),
    ...unread.filter(r => state.failed.has(r.id!))].slice(0, limit);
  let limited = false;
  for (let n = 0; n < pending.length && !limited; n += 5) {
    await Promise.all(pending.slice(n, n + 5).map(async row => {
      const id = row.id!;
      try {
        if (reads) reads.attempted++;
        const detail = await get(id);
        const value = detail ? merge(row, detail) : "unavailable";
        if (typeof value === "string") { state.failed.set(id, value); return; }
        const bytes = Buffer.byteLength(JSON.stringify(value));
        if (session.bytes + bytes > maxSessionBytes) { state.failed.set(id, "size_limit"); return; }
        session.bytes += bytes;
        state.loaded.set(id, value);
        state.failed.delete(id);
      } catch (error) {
        if (error instanceof ConnectionSwitchInterruptedError || isSetupModeError(error)) throw error;
        const rate = (error as { status?: number } | null)?.status === 429;
        limited ||= rate;
        state.failed.set(id, rate ? "rate_limited" : "unavailable");
      }
    }));
  }
  return limited;
}

async function supplement(api: ApiContext, data: YearLedger, coverage: DetailCoverage, session: ReadSession, page: boolean) {
  const { groups, cutoff_until, cutoff_through } = purchaseWindows(data);
  coverage.cutoff_until = cutoff_until;
  coverage.cutoff_through = cutoff_through;
  const complete = coverage.mode === "complete";
  const purchaseOffsets = complete ? offsetCandidates(data.journals, data.purchases ?? []) : [];
  const saleOffsets = complete ? offsetCandidates(data.journals, data.sales ?? []) : [];
  const needOffsets = new Set(purchaseOffsets.filter(i => i.settlements == null));
  const needItems = new Set(Object.values(groups).flat().filter(i => !i.items?.length));
  // The same purchase GET can supply both lines and offset identifiers.
  // Count both requirements, but fetch each invoice at most once per pass.
  const candidates = complete ? [...new Set([...needItems, ...needOffsets])]
    : purchaseDetailPlan(data, purchaseDetailLimit);
  const reads = coverage.detail_reads;
  let limited = await fetchBatch(session, session.purchases, candidates, reads, page ? 0 : reads?.per_source_limit ?? purchaseDetailLimit,
    id => api.purchaseInvoices.get(id), (header, detail) => {
      if (!needOffsets.has(header)) return mergePurchase(header, detail);
      if (detail.is_deleted) return "deleted";
      const settlements = verifiedOffsets(header, detail);
      if (!settlements) return "mismatch";
      const result = needItems.has(header) ? mergePurchase(header, detail) : header;
      return typeof result === "string" ? result : { ...result, settlements };
    });
  if (purchaseOffsets.length) {
    coverage.sources.purchase_offsets = detailCounts(purchaseOffsets, session.purchases, i => Array.isArray(i.settlements));
    for (const row of purchaseOffsets) Object.assign(row, session.purchases.loaded.get(row.id!));
  }
  const tx = matchingControlTransactions(data.accounts, data.journals, data.sales, data.purchases, data.transactions ?? [], true);
  // Month-end and aging verify the same payments in the same way. Not for a
  // page: its lists may come from the cache, so it must not complete the check.
  const evidence = paymentEvidence(getBundleRecordIdentity().stableIdentity, data.journals);
  const proofs = new Map(complete && !page ? tx.map(t => [t.id!, evidence(t)] as const) : []);
  for (const t of proofs.size ? tx : []) {
    if (t.items?.length || session.transactions.loaded.has(t.id!)) continue;
    const items = recallDetail<NonNullable<Transaction["items"]>>(api.transactions, paymentKey(t), proofs.get(t.id!));
    if (!items) continue;
    const value = { ...t, items };
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (session.bytes + bytes > maxSessionBytes) break;
    session.bytes += bytes;
    session.transactions.loaded.set(t.id!, value);
    session.transactions.failed.delete(t.id!);
  }
  const missingTx = tx.filter(t => !t.items?.length && !session.transactions.loaded.has(t.id!));
  if (saleOffsets.length) {
    // Reserve room for transactions so repeated invoice failures cannot
    // consume the entire call budget on every continuation.
    const salesLimit = reads ? Math.min(reads.per_source_limit,
      Math.max(0, reads.total_limit - reads.attempted - Math.min(missingTx.length, detailGetLimit))) : detailGetLimit;
    const salesLimited = await fetchBatch(session, session.sales, saleOffsets.filter(i => i.settlements == null), reads,
      page || limited ? 0 : salesLimit, id => api.saleInvoices.get(id), (header, detail) => {
        if (detail.is_deleted) return "deleted";
        const settlements = verifiedOffsets(header, detail);
        return settlements ? { ...header, settlements } : "mismatch";
      });
    limited ||= salesLimited;
    coverage.sources.sales_offsets = detailCounts(saleOffsets, session.sales, i => Array.isArray(i.settlements));
    data.sales = data.sales!.map(i => session.sales.loaded.get(i.id!) ?? i);
  }
  if (data.purchases) {
    for (const key of Object.keys(groups) as (keyof typeof groups)[]) {
      const rows = groups[key];
      const counts = detailCounts(rows, session.purchases, i => !!i.items?.length);
      for (const row of rows) Object.assign(row, session.purchases.loaded.get(row.id!));
      counts.item_count = rows.reduce((sum, i) => sum + (i.items?.length ?? 0), 0);
      coverage.sources[key] = counts;
    }
  }
  if (data.transactions) {
    await fetchBatch(session, session.transactions, missingTx, reads,
      !complete || page || limited ? 0 : reads?.per_source_limit ?? detailGetLimit,
      id => api.transactions.get(id), (header, detail) => {
        const match = mergeControlTransaction(header, detail);
        if (match?.items) rememberDetail(api.transactions, paymentKey(header), proofs.get(header.id!), match.items);
        return match?.items ? { ...match, items: keptItems(match.items) } : match ?? "mismatch";
      });
    saveVerifiedDetails(api.transactions);
    coverage.sources.transactions = detailCounts(tx, session.transactions, t => !!t.items?.length);
    data.transactions = data.transactions.map(t => session.transactions.loaded.get(t.id!) ?? t);
  }
  updateStatus(coverage);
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
export function isYearCheckPage(input: { coverage?: string; coverageHandle?: string; readPage?: boolean }): boolean {
  return !!(input.coverage === "complete" && input.coverageHandle && input.readPage);
}

export async function loadYearCheck(api: ApiContext, input: YearCheckOptions, enableSales: boolean,
  date?: string): Promise<YearCheckResult> {
  const asOf = date ?? todayInTallinn();
  const { year } = input;
  const complete = input.coverage === "complete";
  const coverage: DetailCoverage = { mode: complete ? "complete" : "sample", status: "incomplete", sources: {} };
  let journalGap: string | undefined;
  // A page shows a check that is already under way and cannot complete it, so
  // an incremental refresh is enough there. Every other call reads full lists:
  // a changed attachment may not be returned by modified_since.
  const pageOnly = isYearCheckPage(input);
  if (complete && !pageOnly) {
    api.journals.invalidateListCache?.();
    api.transactions.invalidateListCache?.();
  }
  const list = complete ? [{ reportOnly: true }] : [];
  const [accounts, rows, dimensions, clients, info, sales, purchases, transactions, banks] = await Promise.all([
    read(() => api.readonly.getAccounts()),
    complete ? read(() => api.journals.listAll(...list)) : read(() => api.journals.listAllWithPostings(undefined, { maxDetailReads: detailGetLimit })
      .catch(error => {
        if (error instanceof JournalDetailLimitError) {
          journalGap = `Kanderidade lugemiseks kuluks ${error.needed} lisapäringut. Piir on ${error.limit}.`;
        }
        throw error;
      })),
    read(() => api.readonly.getAccountDimensions()), read(() => api.clients.listAll()),
    read(() => api.readonly.getInvoiceInfo()), enableSales ? read(() => api.saleInvoices.listAll()) : null,
    read(() => api.purchaseInvoices.listAll()), read(() => api.transactions.listAll(...list)),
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
  let profitAccountRule: number | undefined, profitRuleGap: string | undefined;
  try {
    const saved = readCurrentYearProfitAccountRule();
    if (saved !== undefined && !chart.some(a => a.id === saved && a.is_valid !== false && a.account_type_est === "Omakapital")) {
      profitRuleGap = "Salvestatud reegli aruandeaasta kasumi kontot ei leidnud aktiivsete omakapitali kontode hulgast.";
    } else profitAccountRule = saved;
  } catch {
    profitRuleGap = "Aruandeaasta kasumi konto reeglit ei saanud lugeda.";
  }
  let statements, statementGap;
  try {
    statements = readStatementBalances("readOnly");
  } catch {
    statementGap = "Salvestatud pangaväljavõtete lõppsaldosid ei saanud lugeda.";
  }
  const invoices = ordered(purchases)?.map(i => ({ ...i })) ?? null;
  const saved = input.vatHistory ? undefined : await savedPeriod(api, asOf, date ? new Date(date) : undefined);
  const lists = { sales: ordered(sales), purchases: invoices, transactions: ordered(transactions),
    dimensions: ordered(dimensions), clients: ordered(clients), bankAccounts: banks };
  coverage.unavailable_lists = Object.entries(lists).filter(([key, value]) => value == null &&
    (key !== "sales" || enableSales)).map(([key]) => key);
  const source = complete ? fingerprint({ company: getBundleRecordIdentity().stableIdentity, info, asOf, year,
    period: input.period, approved: input.approved, assetThreshold: input.assetThreshold, vatHistory: input.vatHistory,
    saved, statements, statementGap, chart, all, enableSales, profitAccountRule, profitRuleGap, ...lists }) : "";
  const page = pageOnly;
  const session = input.coverageHandle ? sessions.get(input.coverageHandle) : startSession(source);
  const now = performance.now();
  if (!session || session.expires <= now || session.fingerprint !== source) {
    if (input.coverageHandle) sessions.delete(input.coverageHandle);
    coverage.status = "restart_required";
    return { ...unavailable(year, asOf, "Jätkamise aeg lõppes või lähteandmed muutusid. Alusta uut täiskontrolli."), coverage };
  }
  if (complete) {
    for (const [key, value] of sessions) if (value.expires <= now) sessions.delete(key);
    if (!input.coverageHandle) {
      if (sessions.size >= 4) sessions.delete(sessions.keys().next().value!);
      sessions.set(session.handle, session);
    }
    coverage.source_fingerprint = source;
    coverage.coverage_handle = session.handle;
    // Larger detail batches amortise the full header/rules check. Its scope
    // and the worst-case call budget (four sources × 100) stay unchanged.
    const size = input.coverageBatchSize;
    const limit = size != null && Number.isInteger(size) && size >= detailGetLimit && size <= 200 ? size : detailGetLimit;
    coverage.detail_reads = { per_source_limit: limit, total_limit: 4 * detailGetLimit, attempted: 0 };
    const required = all.filter(j => !j.is_deleted && j.effective_date <= asOf);
    await fetchBatch(session, session.journals, required.filter(j => !j.postings?.length), coverage.detail_reads, page ? 0 : limit,
      id => api.journals.get(id), mergeJournal);
    const counts = detailCounts(required, session.journals, j => !!j.postings?.length);
    coverage.sources.journals = counts;
    if (counts.pending || counts.unavailable) {
      updateStatus(coverage);
      return { ...unavailable(year, asOf, "Kanderidade lugemine on pooleli. Jätka sama tunnusega."), coverage,
        detail_get_limit: limit, purchase_detail_get_limit: limit };
    }
    for (const [i, j] of all.entries()) all[i] = session.journals.loaded.get(j.id!) ?? j;
  }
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
  const closeAccounts = resolveCloseAccounts(chart, undefined, profitAccountRule);
  let period;
  try {
    period = resolveReportFinancialPeriod({ year, journals, accounts: closeAccounts,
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
  const data: YearLedger = {
    vatHistory: input.vatHistory ?? saved?.history, vatFromOwnerSetting: saved?.ownerSetting, assetThreshold: input.assetThreshold,
    statements, statementGap, ...lists,
    year, period, incompleteOpening, closeAccounts, profitAccountRule, profitRuleGap, asOf, end, salesDisabled: !enableSales,
    legalForm: form(info?.invoice_company_name), approved: input.approved, accounts: chart, journals,
  };
  await supplement(api, data, coverage, session, page);
  const result = runYearCheck(data, coverage);
  result.coverage = coverage;
  if (coverage.detail_reads) result.detail_get_limit = result.purchase_detail_get_limit = coverage.detail_reads.per_source_limit;
  if (complete && coverage.status === "complete" && result.ledger_fingerprint) result.open_balances = annualInvoiceBalances(data);
  if (input.annualReview) attachAnnualReview(result, data, input.annualReview, info?.invoice_company_name,
    getBundleRecordIdentity().stableIdentity);
  return result;
}
