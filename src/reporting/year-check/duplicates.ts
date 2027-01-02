import { verifiedPostingEurAmount } from "../../account-postings.js";
import { findDuplicatePostingsInJournals, journalSourceReferenceIdentity, transactionSourceReferenceIdentity } from "../../bank-posting-duplicate-guard.js";
import { documentReferenceOnTransaction, invoiceNumbersNamedInText } from "../../banking/reconciliation/document-reference.js";
import { journalDocumentReferenceKeys } from "../../camt/duplicate-identity.js";
import { normalizeBatchDuplicateKeyPart } from "../../camt/marker-identity.js";
import { businessDaysApart, daysPastDue, WIDE_PAIR_MAX_BUSINESS_DAYS } from "../../date-utils.js";
import { detectDuplicatePurchaseInvoice } from "../../documents/duplicate-evidence.js";
import { journalReferenceKey, textCarriesStrongReference } from "../../journal-reference-scan.js";
import { CAMT_POSTING_SCAN_WINDOW_DAYS, TRANSFER_LEG_WINDOW_CALENDAR_DAYS } from "../../ledger-evidence/windows.js";
import { eurGross, signedByInvoiceType } from "../../money.js";
import { exactCents } from "../../money-cents.js";
import { isInvalidatedPurchaseInvoice, normalizeInvoiceNumberForComparison } from "../../purchase-invoice-status.js";
import { hasWrongSaleInvoiceType } from "../../sales/credit-note.js";
import { isStrictDate } from "../../strict-date.js";
import type { Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import { bankAccountIds, statementAgrees } from "./bank.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

type Invoice = PurchaseInvoice | SaleInvoice;
type Source = { journal: Journal; cents: number; key: string };
type Bill = Source & { invoice: Invoice; number: string; sale: boolean };
type Movement = Source & { tx: Transaction; incoming: boolean; original: number };

function groups<T>(rows: T[], key: (row: T) => string) {
  const index = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    if (!index.has(k)) index.set(k, []);
    index.get(k)!.push(row);
  }
  return index;
}

function verifiedCents(value?: number): number | undefined {
  if (value == null) return;
  try { return exactCents(value); } catch { return; }
}

const operation = (j: Journal) => j.operation_type + ":" + j.operations_id;
const sourceTypes = new Set(["PURCHASE_INVOICE", "SALE_INVOICE", "TRANSACTION"]);

export function duplicateAccountIds(data: YearLedger) {
  const ids = bankAccountIds(data);
  for (const j of data.journals) {
    if (!sourceTypes.has(j.operation_type ?? "") || j.is_deleted || j.effective_date > data.asOf) continue;
    for (const p of j.postings) if (!p.is_deleted) ids.add(p.accounts_id);
  }
  for (const t of data.transactions ?? []) if (t.accounts_id) ids.add(t.accounts_id);
  return ids;
}

function net(j: Journal, account: number, dimension?: number | null) {
  let total = 0;
  for (const p of j.postings) {
    if (p.is_deleted || p.accounts_id !== account || (dimension != null && p.accounts_dimensions_id !== dimension)) continue;
    total += (p.type === "D" ? 1 : -1) * exactCents(verifiedPostingEurAmount(p, j));
  }
  return total;
}

// A manual reversal must undo all legs, including their dimensions. A
// reclassification from direct expense to payable undoes the invoice legs.
function signature(j: Journal, sign: number) {
  const legs = new Map<string, number>();
  for (const p of j.postings) {
    if (p.is_deleted) continue;
    const key = p.accounts_id + "/" + (p.accounts_dimensions_id ?? "");
    const value = exactCents(verifiedPostingEurAmount(p, j));
    legs.set(key, (legs.get(key) ?? 0) + sign * (p.type === "D" ? value : -value));
  }
  return JSON.stringify([...legs].filter(([, value]) => value).sort());
}

function readSources(data: YearLedger, gaps: string[]) {
  const period = (date: string) => date >= data.period.from && date <= data.end;
  const accounts = duplicateAccountIds(data);
  const rows = data.journals.filter(j => j.registered && !j.is_deleted && j.effective_date <= data.asOf &&
    j.operation_type !== "INITIAL" && j.operation_type !== "YEAR_CLOSING" &&
    j.postings.some(p => !p.is_deleted && accounts.has(p.accounts_id)));
  const live = rows.filter(j => {
    try {
      if (!data.invalidEur?.has(j.id!)) {
        for (const p of j.postings) if (!p.is_deleted) exactCents(verifiedPostingEurAmount(p, j));
        return true;
      }
    } catch { /* An unvalued counter-leg can be outside the account set. */ }
    if (period(j.effective_date)) gaps.push(`Kande ${j.id} eurosummat ei saanud kontrollida.`);
    return false;
  });
  const origins = groups(live.filter(j => sourceTypes.has(j.operation_type ?? "")), operation);
  const corrections = groups(live.filter(j => !j.operation_type || j.operation_type === "ENTRY" || j.parent_id != null),
    j => signature(j, -1));
  const used = new Set<Journal>();
  function reversed(j: Journal, number?: string | null) {
    if (!corrections.size) return false;
    const opposite = corrections.get(signature(j, 1))?.find(other => {
      if (other === j || used.has(other)) return false;
      if (other.parent_id != null) return other.parent_id === j.id;
      if (other.effective_date < j.effective_date || !j.clients_id || other.clients_id !== j.clients_id) return false;
      return textCarriesStrongReference(other.document_number, number) || textCarriesStrongReference(other.title, number) ||
        /parandus|tühist|storno|reversal|correction/iu.test(other.title ?? "");
    });
    if (!opposite) return false;
    used.add(opposite);
    return true;
  }
  function posted(type: string, id: number, date: string, number?: string) {
    if (date > data.asOf) return;
    const list = origins.get(type + ":" + id);
    if (list?.length !== 1) {
      if (period(date)) gaps.push(`${number == null ? "Pangatehingu" : "Arve"} ${id} kinnitatud kannet ei saanud üheselt määrata.`);
      return;
    }
    if (!reversed(list[0], number)) return list[0];
  }

  const bills: Bill[] = [];
  for (const invoice of [...(data.purchases ?? []), ...(data.sales ?? [])]) {
    if (isInvalidatedPurchaseInvoice(invoice) || invoice.status === "PROJECT") continue;
    const sale = "sale_invoice_type" in invoice;
    const number = sale ? invoice.number || (invoice.number_prefix ?? "") + invoice.number_suffix : invoice.number;
    const date = invoice.journal_date;
    const value = verifiedCents(invoice.gross_price == null ? undefined : eurGross(invoice));
    if (invoice.status !== "CONFIRMED" || !invoice.clients_id || !isStrictDate(date) || value == null) {
      if (!isStrictDate(date) || period(date)) gaps.push(`Arve ${invoice.id} olek, partner, kuupäev või eurosumma puudub.`);
      continue;
    }
    const journal = posted(sale ? "SALE_INVOICE" : "PURCHASE_INVOICE", invoice.id!, date, number);
    if (!journal || !value) continue;
    // RIK books a wrong type such as CREDIT_INVOICE as an ordinary sale: it keeps its sign.
    bills.push({ journal, invoice, sale, number, cents: sale && !hasWrongSaleInvoiceType(invoice) ? signedByInvoiceType(value, invoice) : value,
      key: (sale ? "sale:" : "purchase:") + invoice.id });
  }

  const movements: Movement[] = [];
  for (const source of data.transactions ?? []) {
    let tx = source;
    if (isInvalidatedPurchaseInvoice(tx) || tx.status === "PROJECT") continue;
    if (!tx.accounts_id || tx.status !== "CONFIRMED" || !isStrictDate(tx.date)) {
      if (!isStrictDate(tx.date) || period(tx.date)) gaps.push(`Pangatehingu ${tx.id} konto, olek või kuupäev puudub.`);
      continue;
    }
    const journal = posted("TRANSACTION", tx.id!, tx.date);
    if (!journal) continue;
    // A payment made outside the bank often has its dimension only on the
    // booked leg. Use it when that leg leaves a single possibility.
    const account = tx.accounts_id;
    const booked = new Set(journal.postings.filter(p => !p.is_deleted && p.accounts_id === account)
      .map(p => p.accounts_dimensions_id));
    const [only] = booked;
    if (!tx.accounts_dimensions_id && only && booked.size === 1) tx = { ...tx, accounts_dimensions_id: only };
    if (!tx.accounts_dimensions_id || [...booked].some(id => !id)) {
      if (period(tx.date)) gaps.push(`Kande ${journal.id} konto ${account} ${[...booked].every(Boolean) && booked.size > 1 ? "read on mitmel alamkontol" : "real puudub alamkonto"}. Topeltkirjendust ei saanud kontrollida.`);
      continue;
    }
    // The booked bank leg establishes direction even for old unsigned rows.
    const bank = net(journal, account, tx.accounts_dimensions_id);
    const value = verifiedCents(tx.base_amount ?? (tx.cl_currencies_id === "EUR" ? tx.amount : undefined));
    if (!value || Math.abs(bank) !== value) {
      if (period(tx.date)) gaps.push(`Pangatehingu ${tx.id} ja kande ${journal.id} summat ei saanud võrrelda.`);
      continue;
    }
    movements.push({ tx, journal, incoming: bank > 0, cents: value, original: value, key: "transaction:" + tx.id });
  }
  const banks = bankAccountIds(data);
  const manual = live.filter(j => (!j.operation_type || j.operation_type === "ENTRY") && !j.parent_id &&
    j.postings.some(p => !p.is_deleted && banks.has(p.accounts_id)) &&
    !used.has(j) && !reversed(j, j.document_number)).filter(j => !used.has(j));
  for (const j of manual) {
    if (period(j.effective_date) && j.postings.some(p => !p.is_deleted && banks.has(p.accounts_id) && !p.accounts_dimensions_id)) {
      gaps.push(`Kande ${j.id} pangareal puudub alamkonto. Topeltkirjendust ei saanud kontrollida.`);
    }
  }
  return { bills, movements, manual, banks, period };
}

function applyCredits(bills: Bill[]) {
  const pool = bills.filter(b => b.cents > 0);
  const issuer = (b: Bill) => [b.sale, b.invoice.clients_id, b.invoice.cl_currencies_id].join("/");
  const positive = groups(pool, issuer);
  for (const credit of bills.filter(b => b.cents < 0)) {
    const link = "credit_sale_invoices_id" in credit.invoice && credit.invoice.credit_sale_invoices_id;
    const candidates = positive.get(issuer(credit)) ?? [];
    const match = candidates.find(b => b.cents >= -credit.cents && (link ? b.invoice.id === link :
      b.journal.effective_date <= credit.journal.effective_date &&
      (normalizeInvoiceNumberForComparison(credit.number) === normalizeInvoiceNumberForComparison(b.number) ||
        textCarriesStrongReference(credit.invoice.notes, b.number))));
    if (match) match.cents += credit.cents;
  }
  return pool.filter(b => b.cents > 0);
}

function applyRefunds(movements: Movement[]) {
  const byParty = groups(movements, m => m.tx.clients_id ? "client:" + m.tx.clients_id : m.tx.bank_account_no || "");
  for (const [party, rows] of byParty) {
    if (!party) continue;
    rows.sort((a, b) => a.tx.date.localeCompare(b.tx.date) || a.tx.id! - b.tx.id!);
    for (const refund of rows) {
      if (!/tagasi(?:makse|kanne|tus)|refund|reversal|storno|topeltmakse/iu.test(refund.tx.description ?? "")) continue;
      const named = [...invoiceNumbersNamedInText(refund.tx.description)];
      const candidates = rows.filter(m => m.incoming !== refund.incoming && m.cents >= refund.cents &&
        m.tx.cl_currencies_id === refund.tx.cl_currencies_id && m.tx.date <= refund.tx.date &&
        (!named.length || named.some(n => documentReferenceOnTransaction(m.tx.description, { number: n })))).reverse();
      const reverse = signature(refund.journal, -1);
      const payment = candidates.find(m => signature(m.journal, 1) === reverse) ??
        (named.length ? candidates.find(m => m.cents === refund.cents) ?? candidates[0] : undefined);
      if (payment) {
        payment.cents -= refund.cents;
        refund.cents = 0;
      }
    }
  }
  return movements.filter(m => m.cents > 0);
}

function bankKey(m: Movement) {
  const t = m.tx;
  const ref = transactionSourceReferenceIdentity(t);
  const identity = ref ?? [t.date, t.clients_id, t.bank_account_no, t.bank_account_name, t.description, t.ref_number];
  return JSON.stringify([t.accounts_id, t.accounts_dimensions_id, t.cl_currencies_id, m.incoming, m.cents, identity]);
}

const genericCardOrTicket = /pilet|ticket|kaardi(?:makse|ost|tehing)|(?:makse|ost) kaardiga|card (?:payment|purchase|transaction)/iu;

// Exact bank references survive date changes. A short settlement delay
// can also explain two different dates for the same client's payment.
function namesPayment(j: Journal, m: Movement): boolean | "uncertain" {
  const ref = transactionSourceReferenceIdentity(m.tx);
  if (ref?.camt && journalDocumentReferenceKeys(j.document_number).includes(ref.camt)) return true;
  const wise = journalSourceReferenceIdentity(j.document_number, m.tx.accounts_dimensions_id)?.wise;
  if (wise && ref?.wise) return wise.id === ref.wise.id && wise.leg === ref.wise.leg;
  if (j.clients_id && j.clients_id !== m.tx.clients_id) return false;
  const days = Math.abs(daysPastDue(j.effective_date, m.tx.date));
  if (days > (j.clients_id ? TRANSFER_LEG_WINDOW_CALENDAR_DAYS : CAMT_POSTING_SCAN_WINDOW_DAYS)) return false;
  if (businessDaysApart(j.effective_date, m.tx.date) > WIDE_PAIR_MAX_BUSINESS_DAYS) return false;
  const named = invoiceNumbersNamedInText(m.tx.description);
  const number = j.document_number?.trim();
  if (ref?.camt && number?.startsWith("BANK:")) return false;
  const manual = invoiceNumbersNamedInText(j.title);
  const sameInvoice = (number && (named.has(journalReferenceKey(number)) || documentReferenceOnTransaction(m.tx.description, { number }))) ||
    [...manual].some(key => named.has(key));
  if (named.size && (number || manual.size) && !sameInvoice) return false;
  if (sameInvoice && j.clients_id) return true;
  const text = normalizeBatchDuplicateKeyPart(m.tx.description ?? undefined);
  if (j.clients_id) return !genericCardOrTicket.test(text) && !genericCardOrTicket.test(j.title ?? "");
  if (text !== normalizeBatchDuplicateKeyPart(j.title) || !/\p{L}/u.test(text) ||
    /^(?:makse|ülekanne|ost|arve|payment|transfer|purchase|invoice)$/u.test(text) ||
    (!sameInvoice && genericCardOrTicket.test(text))) return "uncertain";
  return true;
}

function manualDuplicates(data: YearLedger, entries: Journal[], payments: Movement[], banks: Set<number>,
  period: (date: string) => boolean, gaps: string[]) {
  const findings: Finding[] = [];
  const bankLegs = (j: Journal) => j.postings.filter(p => !p.is_deleted && banks.has(p.accounts_id));
  const paired = (j: Journal) => new Set(bankLegs(j).map(p => p.type)).size > 1;
  const candidates = entries.flatMap(j => {
    const legs = bankLegs(j);
    const first = legs[0];
    if (!first?.accounts_dimensions_id || legs.some(p => p.accounts_id !== first.accounts_id ||
      p.accounts_dimensions_id !== first.accounts_dimensions_id || p.type !== first.type)) return [];
    const account = first.accounts_id, dimension = first.accounts_dimensions_id;
    const amount = net(j, account, dimension);
    return amount ? [{ j, account, dimension, amount }] : [];
  });
  const byLeg = groups(candidates, c => [c.account, c.dimension, c.amount].join("/"));
  const used = new Set<Journal>();
  const uncertain = new Set<Journal>();
  const report = (rows: typeof candidates, movement?: Movement) => {
    const { account, dimension, amount } = rows[0];
    const journals = [...(movement ? [movement.journal] : []), ...rows.map(r => r.j)];
    if (!journals.some(j => period(j.effective_date))) return;
    const dates = journals.map(j => j.effective_date).sort();
    if (statementAgrees(data, { accounts_id: account, accounts_dimensions_id: dimension, date: dates.at(-1)! })) return;
    const ids = journals.map(j => j.id!);
    findings.push({ code: "duplicate_bank_row", level: "question", count: ids.length, date: dates[0],
      amounts: { amount: Math.abs(amount) * (ids.length - 1) / 100 },
      client_id: movement?.tx.clients_id ?? rows[0].j.clients_id ?? undefined,
      account_ids: [account], dimension_ids: [dimension], journal_ids: ids,
      ...(movement && { transaction_ids: [movement.tx.id!] }),
      cause_ids: [...(movement ? [movement.key] : []), ...ids.map(id => "journal:" + id)],
      message: movement ? "Sama makse võib olla kirjendatud käsitsi ja pangarea järgi."
        : "Sama makse võib olla käsitsi mitu korda kirjendatud.",
      question: "Kas kõik need maksed on ka pangaväljavõttel?",
      action: "Võrdle kandeid ja maksete viiteid väljavõttega." });
  };
  for (const m of payments) {
    const tx = m.tx;
    const pool = byLeg.get([tx.accounts_id, tx.accounts_dimensions_id, m.incoming ? m.original : -m.original].join("/"));
    if (!pool || paired(m.journal)) continue;
    const matches = pool.filter(({ j }) => {
      if (used.has(j)) return false;
      const match = namesPayment(j, m);
      if (match === "uncertain" && (period(j.effective_date) || period(m.journal.effective_date))) {
        const date = j.effective_date > m.journal.effective_date ? j.effective_date : m.journal.effective_date;
        if (!statementAgrees(data, { ...tx, date })) uncertain.add(j);
      }
      return match === true;
    });
    if (!matches.length) continue;
    // Include exact source identities even beyond the settlement window.
    const windowDays = matches.reduce((max, c) => Math.max(max, Math.abs(daysPastDue(c.j.effective_date, tx.date))), 0);
    const hits = findDuplicatePostingsInJournals(matches.map(c => c.j), {
      accountId: tx.accounts_id!, dimensionId: tx.accounts_dimensions_id, date: tx.date,
      amount: m.original / 100, direction: m.incoming ? "D" : "C",
    }, { amountTolerance: 0, windowDays });
    const ids = new Set(hits.filter(h => h.amount != null).map(h => h.journal_id));
    const rows = matches.filter(c => ids.has(c.j.id!));
    if (!rows.length) continue;
    rows.forEach(c => used.add(c.j));
    report(rows, m);
  }
  for (const j of uncertain) {
    if (!used.has(j)) gaps.push("Kandel " + j.id + " puudub partner. Selgituse järgi ei saanud topeltkirjendust kontrollida.");
  }
  const remaining = candidates.filter(({ j }) => !used.has(j) && j.clients_id && /\d/.test(j.document_number ?? ""));
  for (const rows of groups(remaining, ({ j, account, dimension, amount }) =>
    [account, dimension, amount, j.clients_id, j.effective_date, journalReferenceKey(j.document_number)].join("/")).values()) {
    if (rows.length > 1) report(rows);
  }
  return findings;
}

function evidence(bills: Bill[], movements: Movement[], excess: number) {
  const rows = [...bills, ...movements];
  const first = bills[0];
  const tx = movements[0]?.tx;
  const ids = bills.map(b => b.invoice.id!);
  return {
    date: rows.map(r => r.journal.effective_date).sort()[0],
    amounts: { amount: excess / 100 },
    client_id: first?.invoice.clients_id ?? tx?.clients_id ?? undefined,
    party: first?.invoice.client_name ?? tx?.bank_account_name ?? undefined,
    cause_ids: rows.flatMap(r => [r.key, "journal:" + r.journal.id]),
    journal_ids: rows.map(r => r.journal.id!),
    ...(first && (first.sale ? { sale_ids: ids } : { purchase_ids: ids })),
    ...(tx && { transaction_ids: movements.map(m => m.tx.id!),
      account_ids: [...new Set(movements.map(m => m.tx.accounts_id!))] }),
  };
}

export function checkDuplicates(data: YearLedger): CheckResult {
  const findings: Finding[] = [];
  const gaps: string[] = [];
  if (!data.sales) gaps.push(data.salesDisabled ? "Müügiarveid selles seadistuses ei kontrollitud." : "Müügiarveid ei saanud lugeda.");
  if (!data.purchases) gaps.push("Ostuarveid ei saanud lugeda.");
  if (!data.transactions) gaps.push("Pangatehinguid ei saanud lugeda.");
  const { bills, movements, manual, banks, period } = readSources(data, gaps);
  const active = applyCredits(bills);
  const payments = applyRefunds(movements);
  const current = (row: Source) => period(row.journal.effective_date);
  const reported = new Set<Source>();
  // Only the guard's supplier + number hits qualify. Its equal-price hits
  // also include legitimate tickets, top-ups and recurring charges.
  const scan = detectDuplicatePurchaseInvoice(active.flatMap(b => "sale_invoice_type" in b.invoice ? [] : [b.invoice]), {});
  const exact = scan.exact_duplicates as { items: { invoices: { id: number }[] }[] };
  const repeated = new Set(exact.items.flatMap(g => g.invoices.map(i => i.id)));
  const candidates = active.filter(b => b.number?.trim() && (b.sale || repeated.has(b.invoice.id!)));
  for (const group of groups(candidates, b => JSON.stringify([b.sale, b.invoice.clients_id,
    b.sale ? b.number : normalizeInvoiceNumberForComparison(b.number), b.invoice.cl_currencies_id, b.invoice.gross_price])).values()) {
    if (group.length < 2 || !group.some(current)) continue;
    group.forEach(b => reported.add(b));
    findings.push({ code: "duplicate_invoice", level: "question", count: group.length,
      ...evidence(group, [], group.reduce((sum, b) => sum + b.cents, 0) - Math.max(...group.map(b => b.cents))),
      message: "Sama partneri sama numbri, valuuta ja summaga arve on kirjendatud mitu korda.",
      question: "Kas tegu on eri arvetega?", action: "Võrdle arveid, kreeditarveid ja paranduskandeid." });
  }

  const chart = new Map(data.accounts.map(a => [a.id, a.account_type_est]));
  const billKey = (b: Bill) => [b.sale, b.invoice.clients_id, b.invoice.cl_currencies_id, b.cents].join("/");
  const daily = (b: Bill) => billKey(b) + "/" + b.journal.effective_date;
  const billsByDay = groups(active, daily);
  const byAmount = groups(payments, m => [m.incoming, m.tx.clients_id, m.tx.cl_currencies_id, m.original].join("/"));
  for (const bill of active) {
    if (reported.has(bill) || !bill.number) continue;
    const pool = byAmount.get(billKey(bill)) ?? [];
    const matches = pool.filter(m => !reported.has(m) &&
      (documentReferenceOnTransaction(m.tx.description, { number: bill.number }) ||
        invoiceNumbersNamedInText(m.tx.description).has(journalReferenceKey(bill.number))));
    const side = bill.sale ? -1 : 1;
    const role = bill.sale ? "Tulud" : "Kulud";
    // Without an explicit reference require a unique same-day pair and
    // the same full charge to the same income or expense account.
    const named = matches.length > 0;
    if (!named && billsByDay.get(daily(bill))?.length === 1) {
      const sameDay = pool.filter(m => m.journal.effective_date === bill.journal.effective_date);
      const row = sameDay[0];
      if (sameDay.length === 1 && !reported.has(row) && !invoiceNumbersNamedInText(row.tx.description).size &&
        bill.journal.postings.some(p => !p.is_deleted && chart.get(p.accounts_id) === role &&
          side * net(bill.journal, p.accounts_id) === bill.cents && side * net(row.journal, p.accounts_id) === bill.cents)) {
        matches.push(row);
      }
    }
    if (!matches.length || (!current(bill) && !matches.some(current))) continue;
    const repeatedPayment = matches.length > 1;
    const posted = (j: Journal) => j.postings.some(p => !p.is_deleted &&
      chart.get(p.accounts_id) === role && side * net(j, p.accounts_id) > 0);
    if (!repeatedPayment && !(posted(bill.journal) && posted(matches[0].journal))) continue;
    const excess = matches.reduce((sum, m) => sum + m.cents, 0) - (repeatedPayment ? bill.cents : 0);
    if (excess <= 0) continue;
    matches.forEach(m => reported.add(m));
    findings.push({ code: repeatedPayment ? "duplicate_invoice_payment" : "duplicate_invoice_posting",
      level: "question", ...evidence([bill], matches, excess),
      message: repeatedPayment ? "Sama arve number ja täissumma korduvad pangamaksetel."
        : named ? `${bill.sale ? "Tulu" : "Kulu"} on kirjendatud nii arve kui ka sellele viitava pangamakse järgi.`
        : "Arve ja pangamakse järgi on samal päeval samale kontole kirjendatud sama summa.",
      question: repeatedPayment ? "Kas sama arve tasuti mitu korda?" : "Kas arve ja makse käivad sama tehingu kohta?",
      action: "Võrdle arvet, makseid, tagastusi ja paranduskandeid." });
  }

  findings.push(...manualDuplicates(data, manual, payments, banks, period, gaps));
  const repeatedRows = new Map<string, { rows: Movement[]; excess: number }>();
  for (const rows of groups(payments.filter(m => !reported.has(m)), bankKey).values()) {
    if (rows.length < 2 || !rows.some(current)) continue;
    const { tx, cents, incoming } = rows[0];
    const ref = transactionSourceReferenceIdentity(tx);
    if (statementAgrees(data, tx)) continue;
    if (!ref) {
      if (!(tx.clients_id || tx.bank_account_no || tx.bank_account_name) || !tx.description?.trim()) continue;
      // Generic card purchases and tickets often repeat at the same price.
      if (!tx.ref_number?.trim() && genericCardOrTicket.test(tx.description) &&
        !invoiceNumbersNamedInText(tx.description).size) continue;
    }
    const hits = findDuplicatePostingsInJournals(rows.map(m => m.journal), {
      accountId: tx.accounts_id!, dimensionId: tx.accounts_dimensions_id, amount: cents / 100,
      direction: incoming ? "D" : "C", date: tx.date,
    }, { amountTolerance: 0 });
    const ids = new Set(hits.map(hit => hit.journal_id));
    const duplicates = rows.filter(m => ids.has(m.journal.id!));
    if (duplicates.length < 2 || !duplicates.some(current)) continue;
    const key = ref ? "source:" + bankKey(rows[0]) : JSON.stringify(tx.clients_id ?? [tx.bank_account_no, tx.bank_account_name]);
    const group = repeatedRows.get(key) ?? { rows: [], excess: 0 };
    group.rows.push(...duplicates);
    group.excess += (duplicates.length - 1) * cents;
    repeatedRows.set(key, group);
  }
  for (const { rows, excess } of repeatedRows.values()) {
    findings.push({ code: "duplicate_bank_row", level: "question", count: rows.length, ...evidence([], rows, excess),
      message: "Pearaamatus on korduvaid pangamakseid.",
      question: "Kas kõik need maksed on ka pangaväljavõttel?", action: "Võrdle maksete viiteid ja kontojääki väljavõttega." });
  }
  const activity = manual.some(j => period(j.effective_date)) || [...bills, ...movements].some(current);
  return { findings, gaps, ...(!activity && !gaps.length && { notApplicable: "Perioodil puudusid kinnitatud arved ja pangakanded." }) };
}
