import { verifiedPostingEurAmount } from "../../account-postings.js";
import { transactionSourceReferenceIdentity } from "../../bank-posting-duplicate-guard.js";
import { invoiceLinksFromTransaction } from "../../banking/receipt-ledger-check.js";
import { documentReferenceOnTransaction, invoiceNumbersNamedInText, labelledNumberOnInvoice } from "../../banking/reconciliation/document-reference.js";
import { textCarriesReferenceToken } from "../../journal-reference-scan.js";
import { eurGross } from "../../money.js";
import { exactCents } from "../../money-cents.js";
import { normalizeInvoiceNumberForComparison } from "../../purchase-invoice-status.js";
import { hasNonInvoiceHeading } from "../../tools/receipt-extraction.js";
import type { Account, Journal, PurchaseInvoice } from "../../types/api.js";
import { hasTransactionDocument } from "../../tools/document-audit.js";
import { isWiseOwnActivityRow } from "../../wise/preflight.js";
import { exceptionEvidence, periodEntries, type Exception, type PeriodEntry } from "./period-entries.js";
import type { CheckResult, YearLedger } from "./types.js";

export function documentAccountIds(data: YearLedger) {
  const ids = new Set(data.accounts.filter(a => a.account_type_est === "Kulud").map(a => a.id));
  for (const inv of data.purchases ?? []) if (inv.status === "CONFIRMED" && !inv.is_deleted &&
    inv.journal_date >= data.period.from && inv.journal_date <= data.end && inv.liability_accounts_id) {
    ids.add(inv.liability_accounts_id);
  }
  return ids;
}

/** List rows often omit both directions of the payment link. An attachment
 * on an unrelated payment for the same amount is not invoice evidence. */
function documentedPurchases(data: YearLedger) {
  const documented = new Set<number>();
  const payments = new Set<number>();
  const registered = new Map<number, Journal[]>();
  const bySupplier = new Map<number, PurchaseInvoice[]>();
  for (const j of data.journals) {
    if (j.operation_type !== "TRANSACTION" || !j.operations_id || j.is_deleted || !j.registered || j.effective_date > data.asOf) continue;
    if (!registered.has(j.operations_id)) registered.set(j.operations_id, []);
    registered.get(j.operations_id)!.push(j);
  }
  for (const inv of data.purchases ?? []) {
    if (!inv.id || inv.is_deleted || inv.status !== "CONFIRMED" || inv.journal_date > data.asOf) continue;
    if (!bySupplier.has(inv.clients_id)) bySupplier.set(inv.clients_id, []);
    bySupplier.get(inv.clients_id)!.push(inv);
  }
  for (const tx of data.transactions ?? []) {
    if (!tx.id || tx.is_deleted || tx.status !== "CONFIRMED" || tx.date > data.asOf) continue;
    const js = registered.get(tx.id);
    const j = js?.length === 1 ? js[0] : undefined;
    if (!hasTransactionDocument(tx) && !j?.base_document_files_id) continue;
    payments.add(tx.id);
    for (const link of invoiceLinksFromTransaction(tx)) {
      if (link.table === "purchase_invoices") documented.add(link.id);
    }
    if (tx.items?.length || !j || !tx.clients_id || j.clients_id !== tx.clients_id ||
      j.effective_date !== tx.date || data.invalidEur?.has(j.id!)) continue;
    const named = invoiceNumbersNamedInText(tx.description);
    const match = (bySupplier.get(tx.clients_id) ?? []).filter(inv => {
      if (!inv.liability_accounts_id || !inv.number || inv.payment_status !== "PAID" || inv.journal_date > tx.date) return false;
      const sameNumber = normalizeInvoiceNumberForComparison(j.document_number) === normalizeInvoiceNumberForComparison(inv.number);
      if (!(sameNumber || labelledNumberOnInvoice(named, tx, inv) || documentReferenceOnTransaction(tx.description, inv))) return false;
      const payment = tx.base_amount ?? (tx.cl_currencies_id === "EUR" ? tx.amount : undefined);
      const gross = inv.gross_price == null && inv.base_gross_price == null ? undefined : eurGross(inv);
      if (!payment || !gross || gross !== payment) return false;
      try {
        const payable = j.postings.filter(p => !p.is_deleted && p.accounts_id === inv.liability_accounts_id)
          .reduce((sum, p) => sum + exactCents(verifiedPostingEurAmount(p, j)) * (p.type === "D" ? 1 : -1), 0);
        return payable === exactCents(gross);
      } catch { return false; }
    });
    if (match.length === 1) documented.add(match[0].id!);
  }
  for (const inv of data.purchases ?? []) {
    if (inv.id && (inv.base_document_files_id || inv.transactions?.some(id => payments.has(id)))) documented.add(inv.id);
  }
  return documented;
}

function provisional(row: PeriodEntry) {
  const inv = row.invoice;
  const text = [inv?.number, inv?.notes, row.journal.title, row.transaction?.description,
    ...(inv?.items ?? []).map(i => i.custom_title)].filter((s): s is string => !!s);
  if (text.some(s => /\b(?:lõpparve|final invoice|arve ettemaksuarve alusel)\b/iu.test(s))) return false;
  return text.some(s => /(?:^|[\s:])(?:pro[\s-]?forma|ettemaksu\s*arve|(?:prepayment|advance)\s+invoice)(?!\p{L})/iu.test(s) &&
    (hasNonInvoiceHeading(s) || !/vastavalt|alusel|viide|reference|less advance|deducted|arvestatud|maha arvatud/iu.test(s)));
}

function replaced(inv: PurchaseInvoice, later: PurchaseInvoice[]) {
  if (!inv.number?.trim()) return false;
  const number = normalizeInvoiceNumberForComparison(inv.number);
  return later.some(next => next.id !== inv.id && next.journal_date >= inv.journal_date &&
    (normalizeInvoiceNumberForComparison(next.number) === number ||
      (/lõpparve|final invoice|asendab|replaces/iu.test(next.notes ?? "") && textCarriesReferenceToken(next.notes, inv.number))));
}

/** A broker statement, bank fee or accrued tax has a different source from
 * a purchase. Require the nature of the expense and independent journal or
 * transaction evidence together. A supplier's invoice always stays in scope. */
function separateSource(row: PeriodEntry, chart: Map<number, Account>) {
  if (row.invoice) return false;
  const j = row.journal;
  const active = j.postings.filter(p => !p.is_deleted);
  const expense = active.filter(p => p.type === "D" && chart.get(p.accounts_id)?.account_type_est === "Kulud");
  const all = (role: RegExp) => expense.length > 0 && expense.every(p => role.test(chart.get(p.accounts_id)!.name_est));
  if (all(/finants|väärtpaber|investeer|valuuta|kurs|aktsi|fond|financial|investment|exchange loss/iu) &&
    !j.clients_id && /^LY[:-]/u.test(j.document_number ?? "") && /Lightyear/iu.test(j.title ?? "")) return true;
  const tx = row.transaction;
  if (!tx) return false;
  // A monthly subscription alone does not identify a bank fee.
  if (/(?:^|\s)(?:pank|bank)(?:\s|$)/iu.test(tx.bank_account_name ?? "") &&
    /^(?:(?:panga|konto|kaardi|pangakaardi|deebetkaardi|krediitkaardi|paketi)\s*)?(?:kuutasu|haldustasu|teenustasu|monthly fee|service fee)\b/iu
      .test(tx.description?.trim() ?? "") && expense.length === 1 && active.length === 2) return true;
  if (!all(/panga|bank fee|bank charge|finants|financial|teenustasu|commiss/iu)) return false;
  const wise = transactionSourceReferenceIdentity(tx)?.wise;
  return !!(wise && (wise.leg === "fee" || isWiseOwnActivityRow(wise))) ||
    /panga\s*teenustasu|bank (?:service )?(?:fee|charge)|konto haldustasu/iu.test(tx.description ?? "");
}

export function checkDocuments(data: YearLedger): CheckResult {
  const gaps = new Set<string>();
  const entries = periodEntries(data, gaps);
  const chart = new Map(data.accounts.map(a => [a.id, a]));
  const documented = documentedPurchases(data);
  const finals = new Map<number, PurchaseInvoice[]>();
  for (const row of entries) {
    const inv = row.invoice;
    if (!inv || "sale_invoice_type" in inv || provisional(row)) continue;
    if (!finals.has(inv.clients_id)) finals.set(inv.clients_id, []);
    finals.get(inv.clients_id)!.push(inv);
  }
  const rows: Exception[] = [];
  let applicable = false, missing = 0, preliminary = 0;
  for (const row of entries) {
    if (row.journal.effective_date > data.end || separateSource(row, chart)) continue;
    applicable = true;
    const inv = row.invoice;
    if (inv && "sale_invoice_type" in inv) continue;
    const advance = provisional(row);
    if (advance && inv && replaced(inv, finals.get(inv.clients_id) ?? [])) continue;
    const attached = row.journal.base_document_files_id || (inv?.id && documented.has(inv.id)) ||
      (row.transaction && hasTransactionDocument(row.transaction));
    if (attached && !advance) continue;
    if (!attached) missing++;
    if (advance) preliminary++;
    rows.push({ ...row, reason: advance ? "Kulu alus võib olla ettemaksuarve. Lõpparvet ei leidnud."
      : "Kandelt ega seotud andmetest ei leidnud alusdokumendi faili." });
  }
  const result: CheckResult = { findings: [] };
  if (gaps.size) result.gaps = [...gaps];
  else if (!applicable) result.notApplicable = "Kontrollitavaid ostu- ega muid kulukandeid ei olnud.";
  if (rows.length) result.findings.push({
    ...exceptionEvidence(rows), code: "expense_document_review", level: "question",
    message: preliminary ? "Osa kulusid on kirjendatud võimaliku ettemaksuarve alusel." : "Osa kulude juurest ei leidnud alusdokumendi faili.",
    question: preliminary ? "Kus on nende kulude alusdokumendid ja kas ettemaksuarvete kohta saadi lõpparved?"
      : "Kas nende kulude alusdokumendid on talletatud mujal?",
    action: "Kontrolli algdokumente ka väljaspool e-arveldajat ja võrdle neid kulukannetega.",
    amounts: { amount: rows.reduce((sum, r) => sum + r.cents, 0) / 100, missing_count: missing, provisional_count: preliminary },
  });
  return result;
}
