import { bankTransactionDirection, storedTypeContradictsMarker } from "../bank-transaction-direction.js";
import { positiveEurAmount } from "../banking/eur-amount-proof.js";
import { invoiceLinksFromTransaction } from "../banking/receipt-ledger-check.js";
import { salaryPaymentEvidence } from "../banking/salary-payment.js";
import { toUtcDay } from "../date-utils.js";
import { PURCHASE_INVOICE_SAME_AMOUNT_GROSS_TOLERANCE, RECEIPT_SAME_GROSS_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { wiseTagIdentity } from "../ledger-markers/description-codec.js";
import { eurGross } from "../money.js";
import { exactCents } from "../money-cents.js";
import { normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";
import { isStrictDate } from "../strict-date.js";
import type { Journal, PurchaseInvoice, Transaction } from "../types/api.js";
import { isWiseOwnActivityRow } from "../wise/preflight.js";
import type { DocumentReviewInput } from "./document-review.js";
import { indexBy, postingCents } from "./year-check/invoices.js";

type Reason = "attached" | "journal_attachment" | "linked_payment_attachment" | "no_attachment" |
  "own_accounts" | "check_source" | "check_payment_link" | "check_duplicate" | "unconfirmed";
export interface DocumentRow {
  kind: "purchase_invoice" | "transaction" | "journal";
  id: number;
  date: string;
  status: "missing" | "uncertain" | "covered" | "internal_transfer";
  reason: Reason;
  eur?: number;
  journal_id?: number;
  payment_count?: number;
  first_payment_id?: number;
}

function validId(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}
function validDate(date: string) { return typeof date === "string" && isStrictDate(date); }
function cents(value: number | null | undefined) {
  if (value == null) return;
  try { return exactCents(value); } catch { return undefined; }
}
function price(value: number | undefined) {
  const amount = cents(value);
  return amount == null ? {} : { eur: amount / 100 };
}
function unique<T>(group?: T[]) { return group?.length === 1 ? group[0] : undefined; }
function countsBy<T>(rows: T[], key: (row: T) => string) {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  return counts;
}

function bankDimensions(transactions: Transaction[]) {
  const bankByDimension = new Map<number, number | null>();
  for (const t of transactions) {
    if (t.status !== "CONFIRMED" || !validId(t.bank_accounts_id) || !validId(t.accounts_dimensions_id)) continue;
    const previous = bankByDimension.get(t.accounts_dimensions_id);
    bankByDimension.set(t.accounts_dimensions_id, previous === undefined || previous === t.bank_accounts_id ? t.bank_accounts_id : null);
  }
  return bankByDimension;
}

function numberOf(p: PurchaseInvoice) {
  return typeof p.number === "string" ? normalizeInvoiceNumberForComparison(p.number) : "";
}

// These postings can rely on another source (payroll, tax decision or bank
// statement). A human can decide which evidence is appropriate.
function separateSource(t: Transaction, name: string) {
  // Match the fee evidence checked by year-check/documents, including bank
  // subscriptions charged to an ordinary office-expense account.
  if (/(?:pank|bank)(?:\s|$)/iu.test(t.bank_account_name ?? "") &&
    /^(?:(?:panga|konto|kaardi|pangakaardi|deebetkaardi|krediitkaardi|paketi)\s*)?(?:kuutasu|haldustasu|teenustasu|monthly fee|service fee)\b/iu
      .test(t.description?.trim() ?? "")) return true;
  const wise = wiseTagIdentity(t.description);
  if (wise && (wise.leg === "fee" || isWiseOwnActivityRow(wise))) return true;
  return salaryPaymentEvidence(t).explicitSalary || /palga|töötasu|sotsiaalmaks|tulumaks|panga.*tasu|bank fee|payroll/iu.test(name)
    || /panga\s*teenustasu|bank (?:service )?(?:fee|charge)|konto haldustasu/iu.test(t.description ?? "");
}

// Late settlement is possible regardless of the due date. For each supplier
// and amount we need only the earliest invoice and latest unlinked payment,
// never a cross product of recurring invoices and payments. A hit can only
// withhold a request, never prove settlement or transfer an attachment.
function possiblePayments(purchases: PurchaseInvoice[]) {
  const firstInvoice = new Map<string, number>();
  const lastPayment = new Map<string, number>();
  const day = (date: string) => toUtcDay(date) / 86_400_000;
  const window = RECEIPT_SAME_GROSS_WINDOW_DAYS;
  const tolerance = Math.round(PURCHASE_INVOICE_SAME_AMOUNT_GROSS_TOLERANCE * 100);
  const invoiceKeys = (p: PurchaseInvoice) => {
    const keys: string[] = [];
    if (!validId(p.clients_id)) return keys;
    const client = p.clients_id + "/";
    const nominal = cents(p.gross_price);
    if (nominal != null) keys.push(client + "nominal/" + p.cl_currencies_id + "/" + nominal);
    const eur = p.gross_price == null && p.base_gross_price == null ? undefined : cents(eurGross(p));
    if (eur != null) keys.push(client + "eur/" + eur);
    // Bank and invoice rates may differ even for a very late payment.
    // Keep the same earliest-date bound as for nominal matches.
    keys.push(client + "all");
    if (p.cl_currencies_id !== "EUR" || eur == null) keys.push(client + "fx");
    return keys;
  };
  const earliest = (p: PurchaseInvoice) => Math.min(...[p.create_date, p.journal_date].filter(validDate).map(day)) - window;
  for (const p of purchases) {
    const start = earliest(p);
    for (const key of invoiceKeys(p)) firstInvoice.set(key, Math.min(firstInvoice.get(key) ?? Infinity, start));
  }
  return {
    holdPayment(t: Transaction, eur: number | undefined) {
      if (!validId(t.clients_id) || !validDate(t.date)) return false;
      const client = t.clients_id + "/";
      const date = day(t.date);
      let held = false;
      function check(key: string) {
        if (date < (firstInvoice.get(key) ?? Infinity)) return;
        lastPayment.set(key, Math.max(lastPayment.get(key) ?? -Infinity, date));
        held = true;
      }
      check(client + "nominal/" + t.cl_currencies_id + "/" + cents(t.amount));
      if (eur != null) for (let delta = -tolerance; delta <= tolerance; delta++) check(client + "eur/" + (eur + delta));
      check(client + (t.cl_currencies_id !== "EUR" || eur == null ? "all" : "fx"));
      return held;
    },
    holdInvoice(p: PurchaseInvoice) {
      const start = earliest(p);
      return invoiceKeys(p).some(key => (lastPayment.get(key) ?? -Infinity) >= start);
    },
  };
}

// Require the cash leg on the transaction's own dimension. An old unsigned
// type C or text such as "transfer" alone does not establish a payment.
function oppositeLeg(tx: Transaction, registration: Journal | undefined, amount: number | undefined) {
  if (!registration || !validId(tx.accounts_dimensions_id) || !amount || tx.status !== "CONFIRMED" ||
    tx.type !== "C" || storedTypeContradictsMarker(tx)) return;
  const active = registration.postings?.filter(p => !p.is_deleted) ?? [];
  const bank = active.find(p => p.type === "C" && p.accounts_dimensions_id === tx.accounts_dimensions_id);
  const target = active.find(p => p.type === "D");
  if (active.length !== 2 || !bank || !target || (tx.accounts_id != null && tx.accounts_id !== bank.accounts_id) ||
    (registration.clients_id != null && tx.clients_id != null && registration.clients_id !== tx.clients_id) ||
    postingCents(bank, registration) !== amount || postingCents(target, registration) !== amount) return;
  return { bank, target };
}

/** One result per source. A proven payment for an invoice belongs to that
 * invoice even if another instalment settled it in a different month. */
export function collectDocumentRows(input: DocumentReviewInput) {
  const rows: DocumentRow[] = [];
  let invalid = false;
  const inPeriod = (date: string) => {
    if (!validDate(date)) { invalid = true; return false; }
    return date >= input.dateFrom && date <= input.dateTo;
  };
  const seen = new Set<string>();
  function accept(kind: DocumentRow["kind"], id?: number): id is number {
    const key = kind + "/" + id;
    if (!validId(id) || seen.has(key)) { invalid = true; return false; }
    seen.add(key);
    return true;
  }
  const headers = input.journals.filter(j => j.registered && !j.is_deleted);
  const byTx = indexBy(headers.filter(j => j.operation_type === "TRANSACTION"), j => j.operations_id);
  const sourceJournals = headers.filter(j => j.operation_type === "PURCHASE_INVOICE");
  const byInvoice = indexBy(sourceJournals, j => j.operations_id);
  const byJournal = indexBy(sourceJournals.filter(j => j.operations_id == null), j => j.id);
  const details = indexBy(input.postings ?? [], j => j.id);
  const chart = new Map(input.accounts?.map(a => [a.id, a]));
  const purchases = input.purchases.filter(p => p.status === "CONFIRMED" && !p.is_deleted);
  const invoices = indexBy(purchases, p => p.id);
  const invoiceKey = (p: PurchaseInvoice) => p.clients_id + "/" + numberOf(p);
  const invoiceCounts = countsBy(purchases, invoiceKey);
  const journalClaims = countsBy(purchases.flatMap(p => p.journals ?? []), String);
  const backlinks = new Map<number, PurchaseInvoice[]>();
  for (const p of purchases) for (const id of p.transactions ?? []) {
    if (!backlinks.has(id)) backlinks.set(id, []);
    backlinks.get(id)!.push(p);
  }
  const payments = new Map<PurchaseInvoice, number[]>();
  const paid = new Map<PurchaseInvoice, { nominal: number; eur: number }>();
  const mixedCurrencies = new Set<PurchaseInvoice>();
  const unlinked: { t: Transaction; current: boolean; amount?: number; leg: ReturnType<typeof oppositeLeg>;
    file: boolean; journalFile: boolean; base: Omit<DocumentRow, "status" | "reason"> }[] = [];
  const attached = new Set<PurchaseInvoice>();
  const ambiguous = new Set<PurchaseInvoice>();
  const transactions = input.transactions.filter(t => !t.is_deleted && !["VOID","INVALIDATED","DELETED"].includes(t.status ?? ""));
  const txById = indexBy(transactions, t => t.id);
  for (const [id, linked] of backlinks) {
    if (!validId(id) || !unique(txById.get(id))) for (const p of linked) ambiguous.add(p);
  }
  const bankIds = bankDimensions(transactions);
  const txKey = (t: Transaction) => [t.type, t.accounts_dimensions_id, t.date, t.clients_id, t.cl_currencies_id, t.amount].join("/");
  const txCounts = countsBy(transactions, txKey);
  for (const t of transactions) {
    const current = inPeriod(t.date);
    const links = invoiceLinksFromTransaction(t).filter(l => l.table === "purchase_invoices");
    const reverse = t.id ? backlinks.get(t.id) : undefined;
    if (!links.length && !reverse && bankTransactionDirection(t) === "incoming" && !storedTypeContradictsMarker(t)) continue;
    if (!current && !links.length && !reverse && (!validId(t.clients_id) || !purchases.length)) continue;
    if (!accept("transaction", t.id)) continue;
    const registrations = byTx.get(t.id);
    const header = unique(registrations);
    const j = header && validId(header.id) && header.effective_date === t.date ? header : undefined;
    const detail = j && unique(details.get(j.id!));
    const registration = detail && detail.registered && !detail.is_deleted && detail.operation_type === "TRANSACTION" &&
      detail.operations_id === t.id && detail.effective_date === t.date ? detail : j;
    const proof = positiveEurAmount(t);
    const value = proof.ok ? proof.value : undefined;
    const amount = cents(value);
    const leg = oppositeLeg(t, registration, amount);
    const file = validId(t.transactions_files_id) || validId(t.uploaded_files_id);
    const journalFile = validId(j?.base_document_files_id);
    const base = { kind: "transaction" as const, id: t.id, date: t.date, ...price(value), ...(j && { journal_id: j.id }) };
    if (links.length || reverse) {
      const link = unique(links);
      const p = link ? unique(invoices.get(link.id)) : unique(reverse);
      // Neither a total nor a counterparty name identifies an invoice. Hold
      // mixed allocations and conflicting backlinks for a manual comparison.
      if (p && validId(p.id) && unique(invoices.get(p.id)) === p && validDate(p.journal_date) &&
        leg && validId(p.clients_id) && p.clients_id === t.clients_id && (j?.clients_id == null || j.clients_id === p.clients_id) &&
        p.liability_accounts_id === leg.target.accounts_id && (!reverse || unique(reverse) === p) &&
        (t.items?.length ? t.items.every(i => i.relation_table === "purchase_invoices" && i.relation_id === p.id &&
          i.accounts_id === p.liability_accounts_id &&
          (i.clients_id == null || i.clients_id === p.clients_id)) && cents(link?.amount) === amount : !!reverse)) {
        if (current) {
          if (!payments.has(p)) payments.set(p, []);
          payments.get(p)!.push(t.id);
        }
        // For exclusion from the lookalike index, require exact totals in
        // both currencies. An ambiguous leg disqualifies the whole invoice.
        const nominal = cents(t.amount);
        if (nominal && amount && validDate(t.date) &&
          unique(txById.get(t.id)) && (!p.transactions?.length || reverse)) {
          // A verified payment link still identifies the source document
          // when nominal amounts cannot be added across currencies.
          if (t.cl_currencies_id !== p.cl_currencies_id) mixedCurrencies.add(p);
          const sum = paid.get(p) ?? { nominal: 0, eur: 0 };
          if (!mixedCurrencies.has(p)) sum.nominal += nominal;
          sum.eur += amount;
          paid.set(p, sum);
        } else {
          ambiguous.add(p);
        }
        if (file || journalFile) attached.add(p);
        continue;
      }
      for (const l of links) for (const p of invoices.get(l.id) ?? []) ambiguous.add(p);
      for (const p of reverse ?? []) ambiguous.add(p);
      if (current) rows.push({ ...base, status: "uncertain", reason: "check_payment_link" });
      continue;
    }
    unlinked.push({ t, current, amount, leg, file, journalFile, base });
  }
  // First collect the proven links across all months. Neither payment status
  // alone nor a near match (even a one-cent difference) settles an invoice.
  const settled = new Set<PurchaseInvoice>();
  for (const [p, sum] of paid) {
    if (ambiguous.has(p) || mixedCurrencies.has(p) || p.settlements?.length || !numberOf(p) || invoiceCounts.get(invoiceKey(p)) !== 1 ||
      (p.payment_status != null && p.payment_status !== "PAID")) continue;
    if (sum.nominal === cents(p.gross_price) && sum.eur === cents(eurGross(p))) settled.add(p);
  }
  const possible = possiblePayments(purchases.filter(p => !settled.has(p)));
  for (const { t, current, amount, leg, file, journalFile, base } of unlinked) {
    const own = bankIds.get(t.accounts_dimensions_id);
    const other = leg && bankIds.get(leg.target.accounts_dimensions_id ?? 0);
    const targetAccount = leg && chart.get(leg.target.accounts_id);
    if (leg && leg.target.accounts_id === leg.bank.accounts_id && validId(own) && validId(other) && own !== other &&
      chart.get(leg.bank.accounts_id)?.account_type_est === "Varad") {
      if (current) rows.push({ ...base, status: "internal_transfer", reason: "own_accounts" });
    } else if (possible.holdPayment(t, amount)) {
      if (current) rows.push({ ...base, status: "uncertain", reason: "check_payment_link" });
    } else if (!current) {
      continue;
    } else if (file || journalFile) {
      rows.push({ ...base, status: "covered", reason: file ? "attached" : "journal_attachment" });
    } else if (leg && validId(t.clients_id) && targetAccount?.account_type_est === "Kulud" &&
      chart.get(leg.bank.accounts_id)?.account_type_est === "Varad" && !separateSource(t, targetAccount.name_est) &&
      txCounts.get(txKey(t)) === 1 && !t.items?.some(i => i.relation_table !== "accounts")) {
      rows.push({ ...base, status: "missing", reason: "no_attachment" });
    } else {
      rows.push({ ...base, status: "uncertain", reason: t.status === "PROJECT" ? "unconfirmed" : "check_source" });
    }
  }
  for (const p of purchases) {
    const ids = payments.get(p)?.sort((a,b) => a-b);
    if ((!inPeriod(p.journal_date) && !ids) || !accept("purchase_invoice", p.id)) continue;
    // RIK sometimes supplies the journal ID only on the invoice. Do not
    // override an explicit operations_id or share one file across claims.
    const group = byInvoice.get(p.id) ?? (p.journals ?? []).flatMap(id => byJournal.get(id) ?? []);
    const j = unique(group);
    const base = { kind: "purchase_invoice" as const, id: p.id, date: p.journal_date,
      ...price(p.cl_currencies_id === "EUR" ? p.gross_price : p.base_gross_price),
      ...(j && validId(j.id) && { journal_id: j.id }), ...(ids && { payment_count: ids.length, first_payment_id: ids[0] }) };
    if (!numberOf(p) || invoiceCounts.get(invoiceKey(p)) !== 1 || !validId(p.clients_id)) {
      rows.push({ ...base, status: "uncertain", reason: "check_duplicate" });
    } else if (validId(p.base_document_files_id)) {
      rows.push({ ...base, status: "covered", reason: "attached" });
    } else if ((group.length || p.journals?.length) && (!j || !validId(j.id) || j.effective_date !== p.journal_date ||
      (j.clients_id != null && j.clients_id !== p.clients_id) || (j.operations_id == null && journalClaims.get(String(j.id)) !== 1))) {
      rows.push({ ...base, status: "uncertain", reason: "check_source" });
    } else if (validId(j?.base_document_files_id) || attached.has(p)) {
      rows.push({ ...base, status: "covered", reason: attached.has(p) ? "linked_payment_attachment" : "journal_attachment" });
    } else if (ambiguous.has(p) || (!settled.has(p) && possible.holdInvoice(p))) {
      rows.push({ ...base, status: "uncertain", reason: "check_payment_link" });
    } else {
      rows.push({ ...base, status: "missing", reason: "no_attachment" });
    }
  }
  for (const j of headers) {
    if ((j.operation_type && j.operation_type !== "ENTRY") || !inPeriod(j.effective_date) || !accept("journal", j.id)) continue;
    const base = { kind: "journal" as const, id: j.id, date: j.effective_date };
    // A manual accrual may rely on a calculation or another source. Do not
    // request a supplier document just because the journal has no attachment.
    rows.push(validId(j.base_document_files_id) ? { ...base, status: "covered", reason: "attached" }
      : { ...base, status: "uncertain", reason: "check_source" });
  }
  return { rows, invalid };
}
