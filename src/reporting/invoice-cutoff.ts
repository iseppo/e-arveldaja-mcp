import type { Account, Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../types/api.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { controlAccount, controlRole, indexBy, isPaidZeroInvoice, paymentLinks, postingCents } from "./year-check/invoices.js";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import { InvocationStoppedError } from "../invocation-stop.js";
import { reportProgress } from "../progress.js";
import { isSetupModeError } from "../server/setup-mode.js";
import { loadJournalsWithOpeningBalance } from "../opening-balance-journal.js";
import { exactCents } from "../money-cents.js";
import { eurGross, isSaleCreditNote, signedByInvoiceType } from "../money.js";
import { hasWrongSaleInvoiceType, SALE_CREDIT_NOTE_TYPE } from "../sales/credit-note.js";
import { isStrictDate } from "../strict-date.js";
import { addUtcDays, daysPastDue } from "../date-utils.js";
import { todayInTallinn } from "../local-date.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import type { YearLedger } from "./year-check/types.js";
import { isUnpaidPaymentStatus } from "../banking/reconciliation/match-score.js";
import { detailEvidence, paymentEvidence, paymentKey, recallDetail, rememberDetail, saveVerifiedDetails } from "./verified-details.js";
import { getBundleRecordIdentity } from "../accounting-rules.js";
import { balanceBatch, balanceSession, offerDocumentSnapshot, pauseBalance, storeDetail, waitForBalance, type BalanceRead } from "./cutoff-session.js";
export type { BalanceRead, BalanceProgress } from "./cutoff-session.js";

type Invoice = SaleInvoice | PurchaseInvoice;
type Kind = "invoices" | "credits" | "payments" | "refunds" | "settlements" | "write_offs" | "other";
interface Movement {
  date: string;
  journal_id: number;
  account_id: number;
  invoice_id?: number;
  transaction_id?: number;
  kind: Kind;
  source?: "opening" | "unlinked_payment" | "manual" | "prepayment";
  amount: number;
}
interface Books {
  unverifiedDetails?: number;
  accounts: Account[];
  journals: Journal[];
  transactions: Transaction[];
  offsets?: Map<Invoice, number[]>;
}
function controlIds(accounts: Account[], journals: Journal[], source: Invoice[], sales: boolean) {
  const ids = new Set(accounts.filter(a => controlRole(a, sales)).map(a => a.id));
  const chart = new Map(accounts.map(a => [a.id, a]));
  for (const inv of source) {
    const id = "sale_invoice_type" in inv ? inv.receivable_accounts_id : inv.liability_accounts_id;
    if (id && !inv.is_deleted && inv.status === "CONFIRMED" &&
      chart.get(id)?.account_type_est === (sales ? "Varad" : "Kohustused")) ids.add(id);
  }
  for (const j of journals) {
    if (!j.registered || j.is_deleted || !j.postings?.length || j.operation_type !== (sales ? "SALE_INVOICE" : "PURCHASE_INVOICE")) continue;
    const id = controlAccount(j, sales, chart);
    if (id && !/pank|kassa|bank|cash/i.test(chart.get(id)?.name_est ?? "")) ids.add(id);
  }
  return ids;
}

/** List rows often omit distributions. Only hydrate payments touching a control account. */
export function matchingControlTransactions(accounts: Account[], journals: Journal[], sales: SaleInvoice[] | null,
  purchases: PurchaseInvoice[] | null, transactions: Transaction[], includePresent = false) {
  const controls = new Set([...(sales ? controlIds(accounts, journals, sales, true) : []),
    ...(purchases ? controlIds(accounts, journals, purchases, false) : [])]);
  const ids = new Set(journals.filter(j => j.registered && !j.is_deleted && j.operation_type === "TRANSACTION" &&
    j.postings?.some(p => !p.is_deleted && controls.has(p.accounts_id))).map(j => j.operations_id));
  return transactions.filter(t => t.id && ids.has(t.id) && !t.is_deleted && t.status === "CONFIRMED" && (includePresent || !t.items?.length));
}

export function mergeControlTransaction(header: Transaction, detail: Transaction): Transaction | undefined {
  if (!header.id || detail.id !== header.id || detail.is_deleted || detail.status !== "CONFIRMED" ||
    detail.date !== header.date || detail.amount !== header.amount || detail.type !== header.type ||
    detail.cl_currencies_id !== header.cl_currencies_id || detail.clients_id !== header.clients_id ||
    detail.accounts_dimensions_id !== header.accounts_dimensions_id || detail.base_amount !== header.base_amount ||
    !Array.isArray(detail.items) || !detail.items.length || !detail.items.every(i => i && typeof i === "object")) return;
  return { ...header, items: detail.items };
}

/** Only invoice detail includes SETTLEMENT backlinks. Query possible
 * participants, never pair an offset by amount or partner name alone. */
export function offsetCandidates<T extends Invoice>(journals: Journal[], invoices: T[]) {
  const offsetDays = new Map<number, string>();
  for (const j of journals) {
    if (j.operation_type === "SETTLEMENT" && !j.is_deleted && j.registered && j.clients_id &&
      j.effective_date > (offsetDays.get(j.clients_id) ?? "")) offsetDays.set(j.clients_id, j.effective_date);
  }
  return invoices.filter(inv => !inv.is_deleted && inv.status === "CONFIRMED" && inv.id &&
    inv.journal_date <= (offsetDays.get(inv.clients_id) ?? ""));
}

export function verifiedOffsets(inv: Invoice, detail: Invoice): number[] | undefined {
  if (detail.id !== inv.id || detail.is_deleted || detail.status !== inv.status || detail.clients_id !== inv.clients_id ||
    detail.number !== inv.number || inv.journal_date !== detail.journal_date || inv.gross_price !== detail.gross_price ||
    inv.cl_currencies_id !== detail.cl_currencies_id || (inv.base_gross_price != null && inv.base_gross_price !== detail.base_gross_price) ||
    (inv.payment_status != null && inv.payment_status !== detail.payment_status) ||
    ("sale_invoice_type" in inv && (!("sale_invoice_type" in detail) || inv.sale_invoice_type !== detail.sale_invoice_type)) ||
    !Array.isArray(detail.settlements) || !detail.settlements.every(id => Number.isSafeInteger(id) && id > 0)) return;
  return [...new Set(detail.settlements)];
}

const detailBudget = balanceBatch;

/** Errors that end the whole report instead of leaving one part unknown. */
export function endsReport(error: unknown): boolean {
  return error instanceof ConnectionSwitchInterruptedError || isSetupModeError(error) ||
    error instanceof InvocationStoppedError || (error instanceof Error && error.name === "AbortError");
}

export async function loadCutoffBooks(api: ApiContext, sales: SaleInvoice[] | null, purchases: PurchaseInvoice[] | null,
  knownTransactions?: Transaction[], warnings: string[] = [], read?: BalanceRead): Promise<Books | undefined> {
  if (read) {
    delete read.progress;
    delete read.retainForDocuments;
  }
  if (!api.readonly?.getAccounts || !api.journals?.listAllWithPostings || !api.transactions?.listAll) return;
  let limited = false;
  async function attempt<T>(read: () => Promise<T>) {
    try { return await read(); }
    catch (error) {
      if (endsReport(error)) throw error;
      const failure = error as { status?: number; code?: string } | null;
      limited ||= failure?.status === 429 || failure?.code === "auth_cooldown";
      return undefined;
    }
  }
  const [accounts, ledger, transactions] = await Promise.all([
    attempt(() => read ? api.readonly.getAccounts({ fresh: true }) : api.readonly.getAccounts()),
    attempt(() => loadJournalsWithOpeningBalance(api, { reportOnly: true })),
    knownTransactions ?? attempt(() => api.transactions.listAll({ reportOnly: true })),
  ]);
  if (!accounts?.length || !ledger || !transactions || (ledger.opening && (!ledger.opening.journal.registered ||
    ledger.opening.journal.is_deleted || !ledger.opening.journal.postings.some(p => !p.is_deleted)))) {
    if (read?.handle !== undefined) {
      if (limited) {
        waitForBalance(api, read, warnings);
        return;
      }
      read.progress = { status: "incomplete", total: 0, verified: 0, remaining: 0 };
      warnings.push("Balance continuation could not verify the current source lists. Counts are unavailable. Restart without balance_handle.");
      return;
    }
    warnings.push("Ledger or transaction reads failed. Aging uses current invoice statuses and face values only.");
    return;
  }
  const { journals } = ledger;
  const need = matchingControlTransactions(accounts, journals, sales, purchases, transactions);
  const candidates = offsetCandidates(journals, [...(sales ?? []), ...(purchases ?? [])]).filter(inv => inv.settlements == null);
  const total = need.length + candidates.length;
  const identity = getBundleRecordIdentity().stableIdentity;
  const ofPayment = paymentEvidence(identity, journals);
  const settlements = indexBy(journals.filter(j => j.registered && !j.is_deleted && j.operation_type === "SETTLEMENT"), j => j.clients_id ?? undefined);
  const sources = [
    ...need.map(tx => ({ key: paymentKey(tx), evidence: ofPayment(tx) })),
    ...candidates.map(inv => ({ key: ("sale_invoice_type" in inv ? "sale/" : "purchase/") + inv.id,
      evidence: detailEvidence(identity, inv, settlements.get(inv.clients_id)) })),
  ];
  const known = new Map<number, unknown>();
  sources.forEach(({ key, evidence }, index) => {
    const value = recallDetail(api.transactions, key, evidence);
    if (value !== undefined) known.set(index, value);
  });
  if (!read && total - known.size > detailBudget) {
    warnings.push(`Cutoff needs more than ${detailBudget} additional reads (${need.length} payments, ${candidates.length} possible settlement links across the full history, including later dates). ` +
      "Historical balances and advances are unverified. Aging uses current invoice statuses and face values only. " +
      "Use run_accounting_report for the same month_end or aging report and continue with balance_handle.");
    return;
  }
  // Even if a changed ledger now fits one page, reject a stale continuation.
  const paged = read && (total > detailBudget || read.handle !== undefined);
  const session = paged ? balanceSession(api, read, total, [accounts, journals, sales, purchases, transactions], warnings) : undefined;
  if (paged && !session) return;
  const items = session?.items ?? new Map<number, NonNullable<Transaction["items"]>>();
  const links = session?.offsets ?? new Map<number, number[]>();
  const failures = session?.failures ?? new Map<number, string>();
  let sizeLimit = false;
  for (const [index, value] of known) {
    if (items.has(index) || links.has(index) || failures.has(index)) continue;
    if (index < need.length) keep(items, index, value as NonNullable<Transaction["items"]>);
    else keep(links, index, value as number[]);
  }
  const priorVerified = items.size + links.size;
  function keep<T extends unknown[]>(target: Map<number, T>, index: number, value: T) {
    if (!session) target.set(index, value);
    else if (!storeDetail(session, target, index, value)) sizeLimit = true;
  }
  function unresolved(index: number, reason: string) {
    // Never mark an unavailable row as attempted during a 429 batch.
    if (limited && reason === "unavailable") return;
    if (session && reason === "unavailable" && !session.retry.has(index)) {
      if (!storeDetail(session, session.retry, index, reason)) sizeLimit = true;
      return;
    }
    if (!session) failures.set(index, reason);
    else if (!storeDetail(session, failures, index, reason)) sizeLimit = true;
  }
  async function fetchDetail(index: number) {
    const tx = need[index];
    if (tx) {
      const detail = api.transactions.get && await attempt(() => api.transactions.get(tx.id!));
      const match = detail && mergeControlTransaction(tx, detail);
      if (!match?.items) return unresolved(index, !detail ? "unavailable" : !detail.items?.length ? "missing allocations" : "payment mismatch");
      keep(items, index, match.items);
      rememberDetail(api.transactions, sources[index].key, sources[index].evidence, match.items);
    } else {
      const inv = candidates[index - need.length];
      const resource = "sale_invoice_type" in inv ? api.saleInvoices : api.purchaseInvoices;
      const detail = resource?.get && await attempt<Invoice>(() => resource.get(inv.id!));
      const ids = detail && verifiedOffsets(inv, detail);
      if (!ids) return unresolved(index, detail ? "unverified settlement links" : "unavailable");
      keep(links, index, ids);
      rememberDetail(api.transactions, sources[index].key, sources[index].evidence, ids);
    }
  }
  const pending: number[] = [];
  for (let i = 0; i < total && pending.length < detailBudget; i++) {
    if (!items.has(i) && !links.has(i) && !failures.has(i) && !session?.retry.has(i)) pending.push(i);
  }
  // Retry a transient read once, after all still unread rows have priority.
  if (session) for (const i of session.retry.keys()) {
    if (pending.length >= detailBudget) break;
    if (!items.has(i) && !links.has(i) && !failures.has(i)) pending.push(i);
  }
  // The item cache can be older than the lists. Its allocation must not be saved with their newer evidence.
  for (const index of pending) {
    const tx = need[index], inv = candidates[index - need.length];
    if (tx) api.transactions.invalidateItemCache?.(tx.id!);
    else ("sale_invoice_type" in inv ? api.saleInvoices : api.purchaseInvoices)?.invalidateItemCache?.(inv.id!);
  }
  for (let i = 0; !limited && i < pending.length; i += 5) {
    if (session) await reportProgress(priorVerified + i, total);
    await Promise.all(pending.slice(i, i + 5).map(fetchDetail));
    if (sizeLimit) break;
  }
  saveVerifiedDetails(api.transactions);
  const unverifiedDetails = total - items.size - links.size;
  if (session && read && (read.interim || unverifiedDetails > failures.size)) {
    pauseBalance(session, read, priorVerified, warnings, limited, sizeLimit);
    return;
  }
  if (unverifiedDetails) {
    const examples: string[] = [];
    for (const [index, reason] of failures) {
      const tx = need[index], inv = candidates[index - need.length];
      const kind = tx ? "payment" : "sale_invoice_type" in inv ? "sale invoice" : "purchase invoice";
      const id = (tx ?? inv).id;
      examples.push(`${kind} #${Number.isSafeInteger(id) ? id : "unknown"} (${reason})`);
      if (examples.length === 10) break;
    }
    warnings.push(`${unverifiedDetails} payment or settlement detail(s) could not be verified. Check unresolved links and subsequent events. ` +
      examples.join(", ") + (limited ? " Rate limited. Wait for the cooldown before retrying." : ""));
  }
  if (session && read && !unverifiedDetails) offerDocumentSnapshot(session, read);
  const merged = new Map<Transaction, Transaction>();
  for (const [index, allocations] of items) merged.set(need[index], { ...need[index], items: allocations });
  const offsets = new Map<Invoice, number[]>();
  for (const [index, ids] of links) offsets.set(candidates[index - need.length], ids);
  return { accounts, journals, transactions: transactions.map(t => merged.get(t) ?? t), ...(offsets.size && { offsets }),
    ...(unverifiedDetails && { unverifiedDetails }) };
}

function bridge(entries: Movement[], from: string, end: string) {
  const amounts = { opening: 0, invoices: 0, credits: 0, payments: 0, refunds: 0, settlements: 0, write_offs: 0, other: 0, closing: 0 };
  for (const e of entries) {
    if (e.date > end) continue;
    amounts[e.date < from ? "opening" : e.kind] += e.amount;
    amounts.closing += e.amount;
  }
  for (const key of Object.keys(amounts) as (keyof typeof amounts)[]) {
    if (!Number.isSafeInteger(amounts[key])) throw new Error("Invoice balance exceeds exact cent precision.");
    amounts[key] /= 100;
  }
  return amounts;
}
const euros = (m: Movement) => ({ ...m, amount: m.amount / 100 });

interface Party {
  id: number;
  ledger: number;
  unknownLedger: boolean;
  foreign: boolean;
  gaps: Set<string>;
  subsequentGaps: Set<string>;
  prepaymentGaps: Set<string>;
  unlinked: Movement[];
  prepayments: Movement[];
  invoices: Map<number, Movement[]>;
}

/** Signs always express the change in debt. A payment reduces debt. Later
 * movements explain today's status but never alter the dated balance. */
export function reconstructInvoices<T extends Invoice>(books: Books | undefined, source: T[], sales: boolean,
  end: string, from = end.slice(0, 4) + "-01-01", today = todayInTallinn()) {
  if (!books || end > today) return;
  const { accounts } = books;
  const journals = books.journals.filter(j => j.registered && !j.is_deleted &&
    (!isStrictDate(j.effective_date) || j.effective_date <= today));
  const transactions = books.transactions.filter(t => !t.is_deleted && t.status === "CONFIRMED" &&
    (!isStrictDate(t.date) || t.date <= today));
  const controls = controlIds(accounts, journals, source, sales);
  const chart = new Map(accounts.map(a => [a.id, a]));
  const operation = sales ? "SALE_INVOICE" : "PURCHASE_INVOICE";
  const normal = sales ? "D" : "C";
  const invoiceEntries = journals.filter(j => j.operation_type === operation);
  const bySource = indexBy(invoiceEntries, j => j.operations_id);
  const byId = indexBy(invoiceEntries.filter(j => j.operations_id == null), j => j.id);
  const parties = new Map<number, Party>();
  function gaps(p: Party, date?: string) {
    return date && isStrictDate(date) && date > end ? p.subsequentGaps : p.gaps;
  }
  function party(id?: number | null, date?: string, prepayment = false): Party {
    const key = id && Number.isSafeInteger(id) && id > 0 ? id : 0;
    if (!parties.has(key)) parties.set(key, { id: key, ledger: 0, unknownLedger: false, foreign: false,
      gaps: new Set(), subsequentGaps: new Set(), prepaymentGaps: new Set(), unlinked: [], prepayments: [], invoices: new Map() });
    const p = parties.get(key)!;
    if (!key) (prepayment ? p.prepaymentGaps : gaps(p, date)).add("missing_partner");
    return p;
  }
  const invoices = new Map<number, T>();
  const linked = new Map<number, number[]>();
  const accountOf = new Map<number, number>();
  const assigned = new Map<Journal, number>();
  const signed = (j: Journal, account: number) => j.postings.filter(p => !p.is_deleted && p.accounts_id === account)
    .reduce((sum, p) => sum + (p.type === "C" || p.type === "D" ? (p.type === normal ? 1 : -1) * (postingCents(p, j) ?? NaN) : NaN), 0);
  for (const inv of source) {
    if (inv.status === "VOID" || inv.status === "PROJECT" || inv.is_deleted ||
      (isStrictDate(inv.journal_date) && inv.journal_date > today)) continue;
    const id = inv.id;
    const rows = id ? bySource.get(id) ?? (inv.journals ?? []).flatMap(j => byId.get(j) ?? []) : [];
    if (!rows.length && inv.status === "CONFIRMED" && isPaidZeroInvoice(inv)) continue;
    const p = party(inv.clients_id, inv.journal_date);
    const invoiceGaps = gaps(p, inv.journal_date);
    if (!id || inv.status !== "CONFIRMED" || !isStrictDate(inv.journal_date) || invoices.has(id)) {
      invoiceGaps.add("invalid_invoice_identity");
      const duplicate = id && invoices.get(id);
      if (duplicate) gaps(party(duplicate.clients_id, duplicate.journal_date), duplicate.journal_date).add("invalid_invoice_identity");
      continue;
    }
    const j = rows.length === 1 ? rows[0] : undefined;
    const explicit = "sale_invoice_type" in inv ? inv.receivable_accounts_id : inv.liability_accounts_id;
    if (inv.paid_in_cash && j && !j.postings.some(r => !r.is_deleted && (controls.has(r.accounts_id) || r.accounts_id === explicit))) continue;
    const account = j && controlAccount(j, sales, chart, explicit);
    if (account) controls.add(account);
    invoices.set(id, inv);
    p.invoices.set(id, []);
    if (!j?.id || !account || j.clients_id !== inv.clients_id || j.effective_date !== inv.journal_date || assigned.has(j)) {
      invoiceGaps.add("invoice_journal_unverified");
      continue;
    }
    if (inv.cl_currencies_id !== "EUR") {
      if (!inv.cl_currencies_id || inv.journal_date > end) invoiceGaps.add("currency_review");
      else p.foreign = true;
    }
    if (!isUnpaidPaymentStatus(inv.payment_status) && inv.payment_status !== "PAID" && inv.payment_status !== "PARTIALLY_PAID") {
      invoiceGaps.add("unknown_payment_status");
    }
    if (sales && (!("sale_invoice_type" in inv) || !inv.sale_invoice_type || hasWrongSaleInvoiceType(inv) ||
      (inv.sale_invoice_type.trim().toUpperCase() === SALE_CREDIT_NOTE_TYPE) !== Boolean(inv.credit_sale_invoices_id))) {
      invoiceGaps.add("credit_type_review");
    }
    let gross: number | undefined;
    try {
      if (inv.cl_currencies_id === "EUR" && inv.base_gross_price != null && inv.gross_price != null &&
        exactCents(inv.gross_price) !== exactCents(inv.base_gross_price)) invoiceGaps.add("invoice_amount_conflict");
      if (inv.base_gross_price != null || inv.gross_price != null) {
        const eur = eurGross(inv);
        if (eur != null) gross = exactCents("sale_invoice_type" in inv && !hasWrongSaleInvoiceType(inv) ? signedByInvoiceType(eur, inv) : eur);
      }
    } catch { /* Missing or non-cent amount remains unresolved. */ }
    if (gross == null || gross !== signed(j, account)) { invoiceGaps.add("invoice_amount_unverified"); continue; }
    assigned.set(j, account);
    accountOf.set(id, account);
    p.invoices.get(id)!.push({ date: j.effective_date, journal_id: j.id, account_id: account,
      kind: gross < 0 ? "credits" : "invoices", amount: gross, invoice_id: id });
    for (const tx of inv.transactions ?? []) {
      if (!linked.has(tx)) linked.set(tx, []);
      linked.get(tx)!.push(id);
    }
  }

  const receipts = indexBy(journals.filter(j => j.operation_type === "TRANSACTION"), j => j.operations_id);
  const txById = indexBy(transactions, t => t.id);
  // Keep bad subsequent links from suppressing an earlier allocation to the same invoice.
  const isLater = (t: Transaction) => isStrictDate(t.date) && t.date > end;
  const { allocations, invalid } = paymentLinks(sales, transactions.filter(t => !isLater(t)), receipts, linked, accountOf);
  const later = paymentLinks(sales, transactions.filter(isLater), receipts, linked, accountOf);
  const subsequentPaymentGaps = new Set(later.invalid.keys());
  const matched = new Set<string>();
  for (const [id, inv] of invoices) {
    const p = party(inv.clients_id, inv.journal_date);
    const links = [...(allocations.get(id) ?? []), ...(later.allocations.get(id) ?? [])];
    if (invalid.has(id)) p.gaps.add("payment_link_missing");
    if (later.invalid.has(id)) p.subsequentGaps.add("payment_link_missing");
    for (const tx of inv.transactions ?? []) {
      if (links.some(l => l.tx === tx)) continue;
      const txs = txById.get(tx);
      if (txs?.length === 1 && isLater(txs[0])) subsequentPaymentGaps.add(id);
      // An absent backlink target has no provable date.
      gaps(p, txs?.length === 1 ? txs[0].date : undefined).add("payment_link_missing");
    }
    for (const link of links) {
      const tx = txById.get(link.tx)!;
      const j = receipts.get(link.tx)![0];
      if (!j.id || !isStrictDate(link.date) || tx.length !== 1 || link.client !== inv.clients_id ||
        tx[0].items?.some(item => item.relation_id === id && item.relation_table === (sales ? "sale_invoices" : "purchase_invoices") &&
          item.clients_id != null && item.clients_id !== inv.clients_id) ||
        (tx[0].clients_id != null && tx[0].clients_id !== inv.clients_id)) {
        gaps(p, link.date).add("payment_partner_or_identity");
        if (isStrictDate(link.date) && link.date > end) subsequentPaymentGaps.add(id);
        gaps(party(link.client, link.date), link.date).add("payment_partner_or_identity");
        continue;
      }
      const account = accountOf.get(id)!;
      matched.add(j.id + "/" + account);
      p.invoices.get(id)!.push({ date: link.date, journal_id: j.id, account_id: account,
        transaction_id: link.tx, invoice_id: id, kind: link.amount < 0 ? "refunds" : "payments", amount: -link.amount });
    }
  }

  const settlements = new Map<number, number[]>();
  for (const [id, inv] of invoices) for (const sid of inv.settlements ?? books.offsets?.get(inv) ?? []) {
    if (!settlements.has(sid)) settlements.set(sid, []);
    settlements.get(sid)!.push(id);
  }
  const prepayments = new Set(accounts.filter(a => sales
    ? a.account_type_est === "Kohustused" && /ostjate.*ettemaks|saadud ettemaks|customer advance/i.test(a.name_est)
    : a.account_type_est === "Varad" && /ettemaks.*(?:tarnij|hankij)|supplier advance/i.test(a.name_est)).map(a => a.id));
  for (const j of journals) {
    const ids = new Set(j.postings.filter(r => !r.is_deleted && (controls.has(r.accounts_id) || prepayments.has(r.accounts_id))).map(r => r.accounts_id));
    for (const account of ids) {
      const prepayment = !controls.has(account);
      if (prepayment && isStrictDate(j.effective_date) && j.effective_date > end) continue;
      const p = party(j.clients_id, j.effective_date, prepayment);
      const amount = signed(j, account);
      if (!j.id || !Number.isSafeInteger(amount) || !isStrictDate(j.effective_date)) {
        if (prepayment) {
          p.prepaymentGaps.add("journal_amount_or_identity");
          continue;
        }
        gaps(p, j.effective_date).add("journal_amount_or_identity");
        if (!isStrictDate(j.effective_date) || j.effective_date <= end) p.unknownLedger = true;
        continue;
      }
      const movement = { date: j.effective_date, journal_id: j.id, account_id: account, amount };
      if (prepayment) {
        p.prepayments.push({ ...movement, kind: "other", source: "prepayment", amount: -amount });
        continue;
      }
      if (j.effective_date <= end) p.ledger += amount;
      if (assigned.get(j) === account || matched.has(j.id + "/" + account)) continue;
      const kind = j.operation_type === "SETTLEMENT" ? "settlements" :
        sales && j.operation_type === "SALE_INVOICE_HOPELESS" ? "write_offs" : "other";
      const candidates = kind === "settlements" ? settlements.get(j.operations_id!) ?? [] :
        kind === "write_offs" && j.operations_id ? [j.operations_id] : [];
      const uncertain = kind === "settlements" && [...p.invoices.keys()].some(id => {
        const inv = invoices.get(id)!;
        return inv.journal_date <= j.effective_date && inv.settlements == null && !books.offsets?.has(inv);
      });
      if (!uncertain && candidates.length === 1 && p.invoices.has(candidates[0]) && accountOf.get(candidates[0]) === account) {
        p.invoices.get(candidates[0])!.push({ ...movement, kind, invoice_id: candidates[0] });
      } else {
        const payment = j.operation_type === "TRANSACTION";
        p.unlinked.push({ ...movement, kind, ...(payment && { transaction_id: j.operations_id }),
          source: payment ? "unlinked_payment" : j.operation_type === "INITIAL" ? "opening" : "manual" });
        gaps(p, j.effective_date).add(payment ? "unlinked_payment" : j.operation_type === "INITIAL" ? "unallocated_opening" :
          kind === "settlements" ? "unlinked_settlement" : kind === "write_offs" ? "unlinked_write_off" : "manual_or_unmatched");
      }
    }
  }
  const open: T[] = [];
  const partners = [...parties.values()].sort((a, b) => a.id - b.id).map(p => {
    // A later reduction on this partner's control account can obscure the
    // live payment status. Never use it to settle a particular invoice.
    const laterReductions = new Set(p.unlinked.filter(m => m.date > end && m.amount < 0 &&
      (m.source === "unlinked_payment" || m.kind === "settlements" || m.kind === "write_offs")).map(m => m.account_id));
    for (const [id, moves] of p.invoices) {
      const inv = invoices.get(id)!;
      if (!("sale_invoice_type" in inv) || !isSaleCreditNote(inv)) continue;
      const original = p.invoices.get(inv.credit_sale_invoices_id!);
      if (!original || original === moves || accountOf.get(inv.credit_sale_invoices_id!) !== accountOf.get(id) ||
        original[0]?.kind !== "invoices" || moves[0]?.kind !== "credits" || original[0].date > moves[0].date) {
        gaps(p, inv.journal_date).add("credit_link_missing");
        if (moves[0]?.kind === "credits" && moves[0].date > end) laterReductions.add(moves[0].account_id);
      } else {
        original.push(...moves);
        p.invoices.delete(id);
      }
    }
    const rows = [...p.invoices].map(([id, entries]) => {
      const inv = invoices.get(id)!;
      const changes = bridge(entries, from, end);
      const outstanding = bridge(entries, from, today).closing;
      // Excess payments belong in a separate advance/refund review. A
      // subsequent refund cannot turn the earlier credit into a claim.
      if (changes.closing < 0) p.gaps.add("overpayment_or_reverse_balance");
      if (changes.closing > 0 && changes.closing > bridge(entries.filter(e => e.kind === "invoices"), from, end).closing) {
        p.gaps.add("refund_exceeds_payments");
      }
      // A write-off brings no payment, so it does not change the payment status.
      const writtenOff = outstanding === 0 && bridge(entries.filter(e => e.kind !== "write_offs"), from, today).closing > 0;
      const conflict = !writtenOff && isUnpaidPaymentStatus(inv.payment_status) && outstanding <= 0 &&
        entries.some(e => e.kind === "invoices" && e.amount > 0) && entries.some(e => e.amount < 0);
      const laterPartialConflict = !writtenOff && inv.payment_status === "PARTIALLY_PAID" && outstanding === 0 && changes.closing > 0;
      if (inv.payment_status === "PAID" && outstanding !== 0 ||
        inv.payment_status === "PARTIALLY_PAID" && !laterPartialConflict && !writtenOff && (outstanding <= 0 || !entries.some(e => e.amount < 0))) {
        const account = accountOf.get(id);
        const laterGap = subsequentPaymentGaps.has(id) ||
          (outstanding < 0 && (changes.closing > 0 || (changes.closing === 0 && inv.payment_status === "PAID"))) ||
          (outstanding > 0 && account != null && laterReductions.has(account));
        gaps(p, laterGap ? today : inv.journal_date).add("status_not_explained");
      }
      const due = isStrictDate(inv.create_date) && Number.isSafeInteger(inv.term_days) && inv.term_days >= 0 && inv.term_days <= 365000
        ? addUtcDays(inv.create_date, inv.term_days) : null;
      if (changes.closing !== 0 && !due) p.gaps.add("due_date_missing");
      if (changes.closing !== 0 && inv.create_date > end) p.gaps.add("issue_date_after_cutoff");
      return { invoice_id: id, due_date: due, days_overdue: due && changes.closing > 0 ? Math.max(0, daysPastDue(due, end)) : null,
        ...(conflict && changes.closing === 0 && { status_conflict: "NOT_PAID_but_settled" }),
        ...(conflict && changes.closing !== 0 && { subsequent_status_conflict: "NOT_PAID_but_settled" }),
        ...(laterPartialConflict && { subsequent_status_conflict: "PARTIALLY_PAID_but_settled" }), ...changes,
        movements: entries.filter(e => e.date <= end).map(euros), subsequent: entries.filter(e => e.date > end).map(euros) };
    }).filter(row => row.movements.length > 0 || invoices.get(row.invoice_id)!.journal_date <= end);
    const totals = bridge([...p.invoices.values()].flat(), from, end);
    const difference = p.unknownLedger ? null : (p.ledger - exactCents(totals.closing)) / 100;
    if (difference !== 0) p.gaps.add("ledger_difference");
    // An open foreign invoice needs its exchange rate reviewed. Once every
    // invoice is at zero and nothing else is unexplained, no rate is at stake.
    if (p.foreign && (p.gaps.size || rows.some(row => row.closing !== 0))) p.gaps.add("currency_review");
    const verified = !p.gaps.size;
    if (verified) for (const row of rows) {
      if (row.closing <= 0) continue;
      const inv = invoices.get(row.invoice_id)!;
      open.push({ ...inv, base_gross_price: row.closing, payment_status: row.movements.some(e => e.kind === "payments" || e.kind === "settlements" || e.kind === "credits") ? "PARTIALLY_PAID" : "NOT_PAID" });
    }
    return { clients_id: p.id || null, ...totals, ledger: p.unknownLedger ? null : p.ledger / 100, difference,
      verified, total_open: verified ? totals.closing : null, gaps: [...p.gaps], rows,
      subsequent_gaps: [...p.subsequentGaps],
      prepayment_gaps: [...p.prepaymentGaps],
      unlinked: p.unlinked.map(euros), prepayments: p.prepayments.map(euros) };
  });
  const unknown = partners.filter(p => !p.verified);
  const known = partners.filter(p => p.verified).reduce((s, p) => s + exactCents(p.closing), 0) / 100;
  const ledger = partners.some(p => p.ledger == null) ? null : partners.reduce((s, p) => s + exactCents(p.ledger!), 0) / 100;
  const status_conflicts = partners.reduce((n, p) => n + p.rows.filter(r => r.status_conflict).length, 0);
  const subsequent_status_conflicts = partners.reduce((n, p) => n + p.rows.filter(r => r.subsequent_status_conflict).length, 0);
  const prepayment_gap_partners = partners.filter(p => p.prepayment_gaps.length).length;
  const control_account_gap = controls.size === 0;
  const subsequent_gap_partners = partners.filter(p => p.subsequent_gaps.length).length;
  const summary = { from, as_of_date: end, currency: "EUR", control_account_gap, status_conflicts,
    ...(subsequent_gap_partners && { subsequent_gap_partners }),
    ...(subsequent_status_conflicts && { subsequent_status_conflicts }),
    ...(prepayment_gap_partners && { prepayment_gap_partners }),
    verified_open: control_account_gap ? null : known, total_open: control_account_gap || unknown.length ? null : known,
    ledger: control_account_gap ? null : ledger, unresolved_partners: unknown.length };
  const unresolved = new Set(unknown.map(p => p.clients_id));
  const held = source.filter(inv => !inv.is_deleted && inv.status === "CONFIRMED" &&
    (!isStrictDate(inv.journal_date) || inv.journal_date <= end) && !isPaidZeroInvoice(inv) &&
    unresolved.has(inv.clients_id || null));
  const rows = held.map(inv => {
    let face: number | null = null;
    try {
      const eur = inv.gross_price == null && inv.base_gross_price == null ? undefined : eurGross(inv);
      if (eur != null) face = exactCents("sale_invoice_type" in inv && !hasWrongSaleInvoiceType(inv) ? signedByInvoiceType(eur, inv) : eur) / 100;
    } catch { /* No usable face value. */ }
    return { invoice_id: inv.id ?? null, clients_id: inv.clients_id ?? null,
      journal_date: inv.journal_date, current_payment_status: inv.payment_status,
      face_value_eur: face, currency: inv.cl_currencies_id ?? null };
  });
  const missing = rows.filter(row => row.face_value_eur == null).length;
  const face = rows.reduce((n, row) => n + exactCents(row.face_value_eur ?? 0), 0);
  const unverified = { count: held.length, face_value_eur: missing || !Number.isSafeInteger(face) ? null : face / 100,
    missing_eur_count: missing, rows };
  return { open, summary, partners, invoices, sales, unverified };
}

export type Cutoff<T extends Invoice = Invoice> = NonNullable<ReturnType<typeof reconstructInvoices<T>>>;

/** Reuse the complete annual snapshot. Never fetch extra data during projection. */
export function annualInvoiceBalances(data: YearLedger) {
  const books = data.transactions && data.accounts.length && !data.incompleteOpening &&
    data.journals.every(j => !j.registered || j.is_deleted || j.postings?.length)
    ? { accounts: data.accounts, journals: data.journals, transactions: data.transactions } : undefined;
  const side = <T extends Invoice>(rows: T[] | null, sales: boolean) => rows &&
    (reconstructInvoices(books, rows, sales, data.end, data.period.from, data.asOf)?.summary ?? null);
  return { payables: side(data.purchases, false), ...(!data.salesDisabled && { receivables: side(data.sales, true) }) };
}

export function renderCutoff(cutoff: Cutoff | undefined, detail: "compact" | "full") {
  if (!cutoff) return { cutoff: { status: "unavailable", total_open: null } };
  const full = detail === "full";
  const unverified = cutoff.unverified;
  const rows = full ? unverified.rows : unverified.rows.slice(0, 25);
  const draft = (p: Cutoff["partners"][number]) => ({
    status: "draft", clients_id: p.clients_id, as_of_date: cutoff.summary.as_of_date,
    partner: wrapUntrustedOcr(cutoff.invoices.get(p.rows[0].invoice_id)?.client_name ?? undefined),
    direction: cutoff.sales ? "receivable" : "payable", currency: "EUR", balance: p.closing,
    invoices: p.rows.filter(r => r.closing).map(r => ({ invoice_id: r.invoice_id,
      number: wrapUntrustedOcr(cutoff.invoices.get(r.invoice_id)?.number), due_date: r.due_date, balance: r.closing })),
  });
  return { cutoff: { ...cutoff.summary,
    ...(rows.length && { unverified: { ...unverified, rows, ...(rows.length < unverified.count && { truncated: true }) } }),
    status: cutoff.summary.control_account_gap ? "unavailable" :
    cutoff.summary.unresolved_partners ? "incomplete" : "verified",
    ...(full ? { partners: cutoff.partners, confirmation_drafts: cutoff.partners
      .filter(p => p.verified && p.closing > 0 && !p.rows.some(r => r.status_conflict || r.closing < 0)).map(draft) }
      : { detail_hint: "run_accounting_report report=aging detail=full for partner movements and unsent confirmation drafts." }) } };
}
