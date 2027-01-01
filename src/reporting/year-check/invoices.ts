import { EurValuationError, verifiedPostingEurAmount } from "../../account-postings.js";
import { invoiceLinksFromTransaction } from "../../banking/receipt-ledger-check.js";
import { positiveEurAmount } from "../../banking/eur-amount-proof.js";
import { isUnpaidPaymentStatus } from "../../banking/reconciliation/match-score.js";
import { addUtcDays, daysPastDue } from "../../date-utils.js";
import { eurGross, signedByInvoiceType } from "../../money.js";
import { exactCents } from "../../money-cents.js";
import { isOpeningBalanceJournal } from "../../opening-balance-journal.js";
import { hasWrongSaleInvoiceType, SALE_CREDIT_NOTE_TYPE } from "../../sales/credit-note.js";
import { isStrictDate } from "../../strict-date.js";
import type { Account, Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

type Invoice = SaleInvoice | PurchaseInvoice;
export function isPaidZeroInvoice(inv: Invoice): boolean {
  return inv.payment_status === "PAID" && inv.gross_price === 0 && (inv.base_gross_price ?? 0) === 0;
}
interface Position {
  invoice: Invoice;
  cutoff: number;
  remaining: number;
}

const linksMissing = "Kõigi arvete makseid või tasaarveldusi ei saanud kuupäeva ja summa järgi siduda.";
const openingMissing = "Arvete algsaldo jaotus arvete kaupa puudub.";
const partyMissing = "Mõnel arvel või arvekandel puudub partner.";
const sourceMissing = "Kõigi arvete seost kinnitatud kande ja kontoga ei saanud kontrollida.";
const fxMissing = "Valuutaarvete saldosid ja kursivahesid ei kontrollitud.";
const dueMissing = "Kõigi müügiarvete maksetähtajad pole teada.";
const unassignedBalance = "Partnerita kanne võib vahe selgitada. Saldo jaotust partnerite vahel ei saanud kontrollida.";

function journalGap(reason: string, rows: Journal[], fallback: number[] = []) {
  const ids = [...new Set([...rows.flatMap(j => j.id ? [j.id] : []), ...fallback])].sort((a, b) => a - b);
  return ids.length ? `${ids.length === 1 ? "Kanne" : "Kanded"} ${ids.join(", ")}. ${reason}` : reason;
}

interface Difference {
  finding: Finding;
  account?: number;
  delta: number;
  comparableDate: string;
}

/** Equal amounts are not evidence of an invoice link. Only describe a
 * unique offset on one control account and the same comparison date. */
function resolveDifferences(differences: Difference[], sales: boolean): Finding[] {
  const index = new Map<string, Difference[]>();
  const key = (d: Difference, sign: number) => [d.account, d.comparableDate, sign * d.delta].join("/");
  for (const d of differences) {
    const k = key(d, 1);
    if (!index.has(k)) index.set(k, []);
    index.get(k)!.push(d);
  }
  const result: Finding[] = [];
  const paired = new Set<Difference>();
  for (const d of differences) {
    if (paired.has(d)) continue;
    const opposite = index.get(key(d, -1));
    const a = d.finding;
    if (!d.account || index.get(key(d, 1))!.length !== 1 || opposite?.length !== 1) {
      result.push(a);
      continue;
    }
    paired.add(opposite[0]);
    const b = opposite[0].finding;
    const ids = (field: "sale_ids" | "purchase_ids" | "journal_ids" | "transaction_ids") =>
      [...new Set([...(a[field] ?? []), ...(b[field] ?? [])])].sort((x, y) => x - y);
    result.push({
      code: "invoice_partner_mismatch", level: "question", date: a.date === b.date ? a.date : d.comparableDate,
      account_ids: [d.account], client_ids: [a.client_id!, b.client_id!],
      party: [a, b].map(f => f.party || `Partner ${f.client_id}`).join(" / "),
      cause_ids: [...new Set([...(a.cause_ids ?? []), ...(b.cause_ids ?? [])])],
      journal_ids: ids("journal_ids"), transaction_ids: ids("transaction_ids"),
      ...(sales ? { sale_ids: ids("sale_ids") } : { purchase_ids: ids("purchase_ids") }),
      message: "Kahe partneri arvete ja pearaamatu saldod klapivad kokku, aga partnerite kaupa on vahed vastassuunalised.",
      question: "Kas arve ja makse on põhjusega eri partnerite all?",
      action: "Võrdle mõlema partneri arveid, makseid ja paranduskandeid.",
      amounts: { amount: Math.abs(d.delta) / 100, first_invoices: a.amounts!.invoices, first_ledger: a.amounts!.ledger,
        second_invoices: b.amounts!.invoices, second_ledger: b.amounts!.ledger },
    });
  }
  return result;
}

function cents(value: number | undefined): number | undefined {
  if (value == null) return undefined;
  try { return exactCents(value); } catch { return undefined; }
}

export function postingCents(p: Journal["postings"][number], j: Journal) {
  try { return cents(verifiedPostingEurAmount(p, j)); }
  catch (error) {
    if (error instanceof EurValuationError) return undefined;
    throw error;
  }
}

export function indexBy<T>(rows: T[], key: (row: T) => number | undefined) {
  const index = new Map<number, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (id == null) continue;
    if (!index.has(id)) index.set(id, []);
    index.get(id)!.push(row);
  }
  return index;
}

function allowanceRole(a: Account) {
  return a.account_type_est === "Varad" && /ebatõenäoli|nõuete allahind|allowance for doubtful/iu.test(a.name_est);
}

export function controlRole(a: Account, sales: boolean) {
  return sales
    ? a.account_type_est === "Varad" && !allowanceRole(a) &&
      /ostjate(?:lt)? .*arve|nõuded ostjate|trade receivables|accounts receivable/iu.test(a.name_est)
    : a.account_type_est === "Kohustused" &&
      /võlad (?:tarnijatele|hankijatele)|tarnijatele tasumata|trade payables|accounts payable/iu.test(a.name_est);
}

export function controlAccount(j: Journal, sales: boolean, chart: Map<number, Account>, explicit?: number) {
  const type = sales ? "Varad" : "Kohustused";
  const possible = new Set(j.postings.filter(p => !p.is_deleted &&
    chart.get(p.accounts_id)?.account_type_est === type && !chart.get(p.accounts_id)?.is_vat_account)
    .map(p => p.accounts_id));
  if (explicit != null) return possible.has(explicit) ? explicit : undefined;
  return possible.size === 1 ? [...possible][0] : undefined;
}

export function invoiceAccountIds(data: YearLedger): Set<number> {
  const ids = new Set(data.accounts.filter(a => controlRole(a, false) ||
    (!data.salesDisabled && (controlRole(a, true) || allowanceRole(a)))).map(a => a.id));
  const chart = new Map(data.accounts.map(a => [a.id, a]));
  for (const sales of [true, false]) {
    if (sales && data.salesDisabled) continue;
    const operation = sales ? "SALE_INVOICE" : "PURCHASE_INVOICE";
    const missing = new Set<number>();
    const linked = new Set<number>();
    for (const inv of (sales ? data.sales : data.purchases) ?? []) {
      if (inv.is_deleted || inv.status === "VOID") continue;
      const account = "sale_invoice_type" in inv ? inv.receivable_accounts_id : inv.liability_accounts_id;
      if (account) ids.add(account);
      else {
        if (inv.id) missing.add(inv.id);
        for (const id of inv.journals ?? []) linked.add(id);
      }
    }
    if (!missing.size && !linked.size) continue;
    for (const j of data.journals) {
      if (j.is_deleted || j.operation_type !== operation || !(j.operations_id ? missing.has(j.operations_id) : linked.has(j.id!))) continue;
      const account = controlAccount(j, sales, chart);
      if (account) ids.add(account);
    }
  }
  return ids;
}

/** Unlinked payments can reconcile a party total. Only their registered
 * dates affect the cutoff. Never assign individual payment IDs by amount. */
function reconcilePayments(positions: Position[], before: number, after: number, gap: (reason: string) => void) {
  const paid = positions.filter(p => p.invoice.payment_status === "PAID" && p.remaining !== 0);
  const partial = positions.filter(p => p.invoice.payment_status === "PARTIALLY_PAID" && p.remaining > 0);
  const paidTotal = paid.reduce((sum, p) => sum + p.remaining, 0);
  const rest = before + after - paidTotal;
  if (!paid.length && !partial.length) return after ? undefined : 0;
  // With no later or partial collection, the paid invoices explain only
  // their own total. Leave any excess on the ledger side of the comparison.
  if (!partial.length && !after && before > paidTotal && paid.every(p =>
    p.remaining > 0 && p.cutoff >= p.remaining)) return paidTotal;
  if (paid.some(p => p.remaining < 0) || rest < 0 || before < 0 || after < 0 ||
    before > paid.concat(partial).reduce((sum, p) => sum + Math.min(p.cutoff, p.remaining), 0)) return undefined;
  if (rest > 0) {
    // A mix of paid and partial balances on both sides of the cutoff
    // does not establish how much of the partial debt was old.
    if (partial.length !== 1 || (paid.length && before && after)) return undefined;
    const p = partial[0];
    if (rest > p.remaining || (rest === p.remaining && !("is_hopeless" in p.invoice && p.invoice.is_hopeless))) return undefined;
    p.remaining -= rest;
    p.cutoff -= paid.length ? Math.max(0, before - paidTotal) : before;
  } else if (partial.some(p => p.remaining === cents(eurGross(p.invoice)))) return undefined;

  // Equal, simultaneous invoices cannot be distinguished by list evidence.
  // The aggregate debt still stands, but its attribution needs confirmation.
  const openKeys = new Set(positions.filter(p => p.invoice.payment_status !== "PAID" && p.remaining > 0)
    .map(p => p.invoice.journal_date + "/" + p.remaining));
  if (paid.some(p => openKeys.has(p.invoice.journal_date + "/" + p.remaining))) gap(linksMissing);
  return Math.min(before, paidTotal);
}

interface Allocation { date: string; amount: number; tx: number; client: Journal["clients_id"] }

/** Cents the exchange gain adds to a payment in euros that settles one foreign-currency purchase
 * invoice at its booked rate: one negative row, credited in the same journal. 0 for anything else. */
function exchangeGain(t: Transaction, j: Journal, invoiceCents: number): number {
  const row = t.items?.length === 2 ? t.items.find(i => (i.amount ?? 0) < 0) : undefined;
  const gain = row && cents(-row.amount!);
  return gain && invoiceCents === (cents(t.amount) ?? NaN) + gain && j.postings.some(p => !p.is_deleted && p.type === "C" &&
    p.accounts_id === row.accounts_id && postingCents(p, j) === gain) ? gain : 0;
}

/** List rows often lack items. A single explicit invoice backlink and
 * the matching registered contra leg can still prove a simple payment. */
export function paymentLinks(
  sales: boolean, transactions: Transaction[], receipts: Map<number, Journal[]>,
  linked: Map<number, number[]>, accountOf: Map<number, number>,
) {
  const table = sales ? "sale_invoices" : "purchase_invoices";
  const allocations = new Map<number, Allocation[]>();
  const invalid = new Map<number, Journal[]>();
  for (const t of transactions) {
    if (!t.id) continue;
    const links = invoiceLinksFromTransaction(t).filter(l => l.table === table);
    const ids = linked.get(t.id) ?? [];
    if (!t.items?.length && ids.length === 1) links.push({ id: ids[0], table, amount: t.amount });
    if (!links.length) continue;
    const registration = receipts.get(t.id);
    const j = registration?.length === 1 ? registration[0] : undefined;
    const assigned = new Map<number, number>();
    for (const link of links) {
      const account = accountOf.get(link.id);
      const amount = cents(link.amount ?? undefined);
      if (account && amount && amount > 0) assigned.set(account, (assigned.get(account) ?? 0) + amount);
      else invalid.set(link.id, registration ?? []);
    }
    const normal = sales ? "C" : "D";
    // A linked refund reverses a collection. Require the opposite control
    // posting as well as a matching transaction direction, never text alone.
    const refund = t.type === normal;
    const total = [...assigned.values()].reduce((s, v) => s + v, 0);
    const gain = j && !sales && !refund && links.length === 1 ? exchangeGain(t, j, total) : 0;
    const proven = j && t.cl_currencies_id === "EUR" && positiveEurAmount(t).ok &&
      (t.type === "D" || t.type === "C") && j.effective_date === t.date &&
      total <= (cents(t.amount) ?? 0) + gain &&
      [...assigned].every(([account, sum]) => sum === j.postings
        .filter(p => !p.is_deleted && p.accounts_id === account)
        .reduce((s, p) => (p.type === "D" || p.type === "C") && (p.type === normal) !== refund
          ? s + (postingCents(p, j) ?? NaN) : NaN, 0));
    for (const link of links) {
      if (!proven) invalid.set(link.id, registration ?? []);
      if (invalid.has(link.id)) continue;
      if (!allocations.has(link.id)) allocations.set(link.id, []);
      allocations.get(link.id)!.push({ date: t.date, amount: (refund ? -1 : 1) * exactCents(link.amount!), tx: t.id, client: j!.clients_id });
    }
  }
  return { allocations, invalid };
}

/** Reconstruct open positions twice. Subsequent collection mitigates ageing,
 * but cannot pay an invoice retroactively on the balance-sheet date. */
export function checkInvoices(data: YearLedger): CheckResult {
  const findings: Finding[] = [];
  const gaps = new Set<string>();
  const gapClientIds = new Set<number>();
  const chart = new Map(data.accounts.map(a => [a.id, a]));
  const registered = data.journals.filter(j => j.registered && !j.is_deleted && j.effective_date <= data.asOf);
  const transactions = (data.transactions ?? []).filter(t => !t.is_deleted && t.status === "CONFIRMED" && t.date <= data.asOf);
  const txById = new Map(transactions.map(t => [t.id, t]));
  const receipts = indexBy(registered.filter(j => j.operation_type === "TRANSACTION" &&
    !data.invalidEur?.has(j.id!)), j => j.operations_id);
  const clients = new Map((data.clients ?? []).map(c => [c.id, c.name]));
  let applicable = false;

  function compare(sales: boolean, source: Invoice[] | null) {
    if (sales && data.salesDisabled) {
      gaps.add("Selle seadistusega ei kontrollitud müügiarveid.");
      return;
    }
    if (!source) {
      gaps.add(sales ? "Müügiarveid ei saanud lugeda." : "Ostuarveid ei saanud lugeda.");
      return;
    }
    const operation = sales ? "SALE_INVOICE" : "PURCHASE_INVOICE";
    const normal = sales ? "D" : "C";
    const controls = new Set(data.accounts.filter(a => controlRole(a, sales)).map(a => a.id));
    const allowances = new Set(sales ? data.accounts.filter(allowanceRole).map(a => a.id) : []);
    const invoiceJournals = registered.filter(j => j.operation_type === operation);
    const sources = indexBy(invoiceJournals, j => j.operations_id);
    const byId = indexBy(invoiceJournals.filter(j => j.operations_id == null), j => j.id);
    const parties = new Map<number, Invoice[]>();
    const blocked = new Set<number>();
    const partyGap = (id: number, reason: string) => {
      if (Number.isSafeInteger(id) && id > 0) gapClientIds.add(id);
      gaps.add(reason);
    };
    const hold = (id: number, reason: string) => { blocked.add(id); partyGap(id, reason); };
    const linked = new Map<number, number[]>();
    const accountOf = new Map<number, number>();
    for (const inv of [...source].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) {
      if (inv.is_deleted || inv.status === "PROJECT" || inv.status === "VOID") continue;
      if (!isStrictDate(inv.journal_date) || inv.status !== "CONFIRMED") {
        hold(inv.clients_id, sourceMissing);
        continue;
      }
      if (inv.journal_date > data.asOf) continue;
      if (inv.journal_date <= data.end) applicable = true;
      if (!Number.isSafeInteger(inv.clients_id) || inv.clients_id <= 0) { gaps.add(partyMissing); continue; }
      if (sales && (!("sale_invoice_type" in inv) || typeof inv.sale_invoice_type !== "string" ||
        !inv.sale_invoice_type.trim() || hasWrongSaleInvoiceType(inv) ||
        (inv.sale_invoice_type.trim().toUpperCase() === SALE_CREDIT_NOTE_TYPE) !== Boolean(inv.credit_sale_invoices_id))) {
        hold(inv.clients_id, "Müügiarve liik või kreeditarve seos algse arvega on ebaselge.");
        continue;
      }
      const js = sources.get(inv.id!) ?? (inv.journals ?? []).flatMap(id => byId.get(id) ?? []);
      const j = js.length === 1 ? js[0] : undefined;
      const explicit = "sale_invoice_type" in inv ? inv.receivable_accounts_id : inv.liability_accounts_id;
      // Some confirmed zero-total invoices have no journal at all. Cash
      // invoices can either bypass the control account or clear it in a
      // separate transaction. Only the former are outside this comparison.
      if (!js.length && isPaidZeroInvoice(inv)) continue;
      if (inv.paid_in_cash && j && !j.postings.some(p => !p.is_deleted &&
        (controls.has(p.accounts_id) || p.accounts_id === explicit))) continue;
      const account = j && controlAccount(j, sales, chart, explicit);
      if (!j || !inv.id || !account || j.effective_date !== inv.journal_date ||
        j.clients_id !== inv.clients_id || accountOf.has(inv.id)) {
        const reason = journalGap(sourceMissing, js, inv.journals);
        hold(inv.clients_id, reason);
        for (const source of js) if (source.clients_id) hold(source.clients_id, reason);
        continue;
      }
      controls.add(account);
      accountOf.set(inv.id, account);
      if (!parties.has(inv.clients_id)) parties.set(inv.clients_id, []);
      parties.get(inv.clients_id)!.push(inv);
      for (const tx of inv.transactions ?? []) {
        if (!linked.has(tx)) linked.set(tx, []);
        linked.get(tx)!.push(inv.id);
      }
    }

    // Include manual journals, reversals and unmatched control-account balances.
    const rows = registered.filter(j => j.postings.some(p => !p.is_deleted &&
      (controls.has(p.accounts_id) || allowances.has(p.accounts_id))));
    const byParty = indexBy(rows, j => j.clients_id || undefined);
    const pools = new Map<number, number>();
    for (const j of rows) {
      if (j.clients_id || j.effective_date > data.end) continue;
      gaps.add(journalGap(isOpeningBalanceJournal(j) ? openingMissing : partyMissing, [j]));
      for (const p of j.postings) {
        if (p.is_deleted || !controls.has(p.accounts_id)) continue;
        const amount = postingCents(p, j);
        if (amount == null) gaps.add(`Kande ${j.id} eurosummat ei saanud sendi täpsusega kontrollida.`);
        // An unknown leg invalidates this pool, never other controls.
        const value = amount ?? NaN;
        pools.set(p.accounts_id, (pools.get(p.accounts_id) ?? 0) + (p.type === normal ? value : -value));
      }
    }
    const differences: Difference[] = [];
    const { allocations, invalid } = paymentLinks(sales, transactions, receipts, linked, accountOf);
    const settlements = indexBy(rows.filter(j => j.operation_type === "SETTLEMENT"), j => j.operations_id);
    const offsetCounts = new Map<number, number>();
    for (const invoices of parties.values()) for (const inv of invoices) {
      for (const id of inv.settlements ?? []) offsetCounts.set(id, (offsetCounts.get(id) ?? 0) + 1);
    }

    for (const client of [...new Set([...byParty.keys(), ...parties.keys()])].sort((a, b) => a - b)) {
      const gap = (reason: string) => partyGap(client, reason);
      const invoices = parties.get(client) ?? [];
      const journals = byParty.get(client) ?? [];
      if (!journals.some(j => j.effective_date <= data.end) && !invoices.some(i => i.journal_date <= data.end)) continue;
      applicable = true;
      if (!data.transactions) hold(client, linksMissing);
      for (const j of journals) {
        if (isOpeningBalanceJournal(j)) hold(client, journalGap(openingMissing, [j]));
        if (data.invalidEur?.has(j.id!)) hold(client, `Kande ${j.id} eurosummat ei saanud sendi täpsusega kontrollida.`);
      }
      if (blocked.has(client)) continue;
      const positions = new Map<number, Position>();
      const payments = new Set<number>();
      const appliedOffsets = new Set<Journal>();
      const crossPartyInvoices = new Set<number>();
      for (const inv of invoices) {
        if (!isUnpaidPaymentStatus(inv.payment_status) && inv.payment_status !== "PAID" && inv.payment_status !== "PARTIALLY_PAID") {
          hold(client, linksMissing);
          continue;
        }
        if (inv.cl_currencies_id !== "EUR" && !(inv.cl_currencies_id && inv.base_gross_price != null &&
          inv.payment_status === "PAID")) { hold(client, fxMissing); continue; }
        const gross = cents(inv.base_gross_price == null && inv.gross_price == null ? undefined : eurGross(inv));
        if (gross == null) { hold(client, sourceMissing); continue; }
        const amount = "sale_invoice_type" in inv ? signedByInvoiceType(gross, inv) : gross;
        const position = { invoice: inv, cutoff: inv.journal_date <= data.end ? amount : 0, remaining: amount };
        const links = allocations.get(inv.id!) ?? [];
        if (invalid.has(inv.id!) || inv.transactions?.some(id => !links.some(l => l.tx === id))) {
          hold(client, journalGap(linksMissing, invalid.get(inv.id!) ?? []));
        }
        // A settlement can clear both a sale and a purchase. Prove the
        // invoice independently on this side before assigning its control leg.
        for (const id of inv.settlements ?? []) {
          const candidates = settlements.get(id) ?? [];
          const j = candidates.length === 1 ? candidates[0] : undefined;
          if (!j?.id || offsetCounts.get(id) !== 1 || j.clients_id !== client ||
              !isStrictDate(j.effective_date) || j.effective_date < inv.journal_date ||
              invoices.some(i => i.journal_date <= j.effective_date && i.settlements == null)) {
            hold(client, journalGap(linksMissing, candidates));
            continue;
          }
          const legs = j.postings.filter(p => !p.is_deleted && controls.has(p.accounts_id));
          const change = legs.reduce((sum, p) => sum + (p.type === normal ? 1 : -1) * (postingCents(p, j) ?? NaN), 0);
          if (!Number.isSafeInteger(change) || !change || legs.some(p => p.accounts_id !== accountOf.get(inv.id!))) {
            hold(client, journalGap(linksMissing, [j]));
            continue;
          }
          appliedOffsets.add(j);
          position.remaining += change;
          if (j.effective_date <= data.end) position.cutoff += change;
        }
        for (const link of links) {
          // A verified payment reduces the linked invoice, while its ledger
          // entry stays with the actual payee. Keep both sides for pairing.
          if (link.client && link.client !== client && link.date <= data.end) {
            crossPartyInvoices.add(inv.id!);
          } else if (link.client !== client) {
            const reason = journalGap(linksMissing, receipts.get(link.tx) ?? []);
            hold(client, reason);
            if (link.client) partyGap(link.client, reason);
          }
          payments.add(link.tx);
          if (link.date <= data.end) position.cutoff -= link.amount;
          position.remaining -= link.amount;
        }
        positions.set(inv.id!, position);
      }
      for (const pos of positions.values()) {
        const inv = pos.invoice;
        if (!("sale_invoice_type" in inv) || pos.remaining >= 0) continue;
        const original = positions.get(inv.credit_sale_invoices_id ?? 0);
        if (!original || original.remaining < -pos.remaining) { hold(client, linksMissing); continue; }
        original.cutoff += pos.cutoff;
        original.remaining += pos.remaining;
        pos.cutoff = pos.remaining = 0;
      }
      let ledger = 0, currentLedger = 0, subsequent = 0, allowance = 0;
      let unassignedLoss = 0, lossAtCutoff = 0, unassignedPayments = 0, laterPayments = 0;
      const adjustments = new Map<Journal, number>();
      for (const j of journals) {
        const hopeless = j.operation_type === "SALE_INVOICE_HOPELESS";
        const loss = sales && (hopeless || (j.postings.filter(p => !p.is_deleted).length === 2 && j.postings.some(p => {
          const a = chart.get(p.accounts_id);
          return !p.is_deleted && a?.account_type_est === "Kulud" && /lootusetu|ebatõenäoli|nõuete allahind|bad debt/iu.test(a.name_est);
        })));
        for (const p of j.postings) {
          if (p.is_deleted || !(controls.has(p.accounts_id) || allowances.has(p.accounts_id))) continue;
          const amount = postingCents(p, j);
          if (amount == null) { hold(client, `Kande ${j.id} eurosummat ei saanud sendi täpsusega kontrollida.`); continue; }
          const change = p.type === normal ? amount : -amount;
          if (allowances.has(p.accounts_id)) { allowance -= change; continue; }
          const payment = j.operation_type === "TRANSACTION";
          const before = j.effective_date <= data.end;
          currentLedger += change;
          if (before) ledger += change;
          if (payment && !payments.has(j.operations_id!)) {
            const tx = txById.get(j.operations_id);
            if (!tx || tx.date !== j.effective_date || receipts.get(j.operations_id!)?.length !== 1) {
              hold(client, journalGap(linksMissing, [j]));
            }
            if (before) unassignedPayments -= change;
            else laterPayments -= change;
          }
          if (j.operation_type !== operation && !loss && !appliedOffsets.has(j) && !(payment && payments.has(j.operations_id!))) {
            if (before) adjustments.set(j, (adjustments.get(j) ?? 0) + change);
            else if (!payment) subsequent += change;
          }
          if (!loss) continue;
          const matches = [...positions.values()].filter(pos => hopeless && j.operations_id
            ? pos.invoice.id === j.operations_id : j.document_number && pos.invoice.number === j.document_number);
          if (matches.length !== 1) {
            if (j.effective_date <= data.end) lossAtCutoff -= change;
            unassignedLoss -= change;
            continue;
          }
          if (j.effective_date <= data.end) matches[0].cutoff += change;
          matches[0].remaining += change;
        }
      }
      if (blocked.has(client)) continue;
      // Only a recognised write-off, net of any reversal, can reduce the
      // outstanding pool. Identify an entire invoice only if the other
      // open invoices cannot explain that write-off in combination.
      const open = [...positions.values()].filter(p => p.invoice.payment_status !== "PAID" && p.remaining > 0);
      if (unassignedLoss > 0 && (lossAtCutoff === unassignedLoss || !lossAtCutoff)) {
        const possible = open.filter(p => p.remaining <= unassignedLoss && (!lossAtCutoff || p.cutoff >= p.remaining));
        if (possible.reduce((sum, p) => sum + p.remaining, 0) === unassignedLoss) {
          for (const p of possible) {
            if (lossAtCutoff) p.cutoff -= p.remaining;
            p.remaining = 0;
          }
          lossAtCutoff = unassignedLoss = 0;
        }
      }
      const paidAtCutoff = reconcilePayments([...positions.values()], unassignedPayments, laterPayments, gap);
      // Today's PAID flag cannot date the settlement. If even all known
      // payments leave a shortfall on those older invoices, compare today's
      // balances instead. A partial status alone gives no exact open amount.
      const current = paidAtCutoff == null;
      if (current) {
        const paid = [...positions.values()].filter(p => p.invoice.payment_status === "PAID" && p.cutoff > 0)
          .reduce((sum, p) => sum + Math.min(p.cutoff, p.remaining), 0);
        if (paid <= 0 || paid <= unassignedPayments + laterPayments ||
          open.some(p => p.invoice.payment_status === "PARTIALLY_PAID")) { gap(linksMissing); continue; }
        ledger = currentLedger;
      }
      let expected = current ? 0 - unassignedLoss : 0 - lossAtCutoff - paidAtCutoff;
      let flagged = 0;
      const old: Position[] = [];
      for (const pos of positions.values()) {
        const inv = pos.invoice;
        if (!current) expected += pos.cutoff;
        if (inv.payment_status === "PAID") continue;
        if (current) { expected += pos.remaining; continue; }
        if (!sales || pos.cutoff <= 0 || pos.remaining <= 0 || !("sale_invoice_type" in inv)) continue;
        if (inv.is_hopeless || inv.is_doubtful) { flagged += pos.remaining; continue; }
        if (!isStrictDate(inv.create_date) || !Number.isSafeInteger(inv.term_days) || inv.term_days < 0) {
          gap(dueMissing);
          continue;
        }
        if (daysPastDue(addUtcDays(inv.create_date, inv.term_days), data.end) > 90) old.push(pos);
      }
      if (flagged > allowance + unassignedLoss) gap("Arve on märgitud kahtlaseks või lootusetuks. Allahindluse summat ei saanud kinnitada.");
      // The marked debt has already been excluded from the old pool.
      const reduction = Math.max(0, Math.max(0, allowance) + Math.max(0, unassignedLoss) - flagged);
      if (unassignedLoss || lossAtCutoff) gap("Kõiki mahakandmisi ei saanud üksikute arvetega siduda.");
      const evidence = {
        client_id: client, party: clients.get(client) ?? invoices[0]?.client_name,
        journal_ids: journals.flatMap(j => j.id ? [j.id] : []).sort((a, b) => a - b),
        account_ids: [...new Set(journals.flatMap(j => j.postings.filter(p => !p.is_deleted &&
          (controls.has(p.accounts_id) || allowances.has(p.accounts_id))).map(p => p.accounts_id)))].sort((a, b) => a - b),
        transaction_ids: [...payments].sort((a, b) => a - b), date: data.end,
      };
      if (current && ledger === expected) { gap(linksMissing); continue; }
      if (ledger !== expected) {
        if (!current && subsequent && ledger + subsequent === expected) { gap(linksMissing); continue; }
        const delta = ledger - expected;
        const accounts = evidence.account_ids.filter(id => controls.has(id));
        const account = accounts.length === 1 ? accounts[0] : undefined;
        const pool = account && pools.get(account);
        if (account && pool && Math.sign(pool) !== Math.sign(delta) && Math.abs(delta) <= Math.abs(pool)) {
          pools.set(account, pool + delta);
          gap(unassignedBalance);
          continue;
        }
        const ids = [...positions.values()].filter(p => crossPartyInvoices.has(p.invoice.id!) ||
          (current ? p.remaining : p.cutoff && p.invoice.payment_status !== "PAID"))
          .map(p => p.invoice.id!);
        const causes = [...adjustments.keys()].filter(j => adjustments.get(j) === ledger - expected &&
          (j.operation_type !== "TRANSACTION" || paidAtCutoff === 0));
        const finding: Finding = {
          ...evidence, ...(sales ? { sale_ids: ids } : { purchase_ids: ids }),
          date: current ? data.asOf : data.end,
          cause_ids: [...(ids.length === 1 ? [(sales ? "sale:" : "purchase:") + ids[0]] : []),
            ...(causes.length === 1 && causes[0].id ? ["journal:" + causes[0].id] : [])],
          transaction_ids: [...new Set([...payments, ...[...adjustments.keys()].flatMap(j =>
            j.operation_type === "TRANSACTION" && j.operations_id ? [j.operations_id] : [])])].sort((a, b) => a - b),
          code: "invoice_balance_mismatch", level: "question",
          message: current ? "Praegune tasumata arvete jääk erineb partneri saldost pearaamatus."
            : sales ? "Ostja arvete jääk erineb pearaamatu saldost." : "Tarnija arvete jääk erineb pearaamatu saldost.",
          question: "Milline makse või parandus selgitab vahet?",
          action: "Võrdle arveid, maksete seoseid ja käsitsi tehtud kandeid.",
          amounts: { invoices: expected / 100, ledger: ledger / 100, difference: (ledger - expected) / 100 },
        };
        differences.push({ finding, account, delta, comparableDate: current ||
          journals.every(j => j.effective_date <= data.end) ? data.asOf : data.end });
        continue;
      }
      if (!old.length) continue;
      if (subsequent < 0) { gap(linksMissing); continue; }
      // Unassigned write-offs and allowances reduce the old pool first.
      // This lower bound does not attribute the adjustment to any invoice.
      const atCutoff = old.reduce((s, p) => s + p.cutoff, 0) - Math.max(0, lossAtCutoff - flagged);
      const outstanding = old.reduce((s, p) => s + p.remaining, 0) - reduction;
      if (outstanding <= 0 || atCutoff <= 0) continue;
      // Keep unrelated invoices out of this question's grouping keys.
      const oldIds = new Set(old.map(p => p.invoice.id!));
      const related = new Set(oldIds);
      for (const inv of invoices) {
        if ("sale_invoice_type" in inv && oldIds.has(inv.credit_sale_invoices_id!)) related.add(inv.id!);
      }
      const oldPayments = new Set([...related].flatMap(id => (allocations.get(id) ?? []).map(l => l.tx)));
      const oldJournals = journals.filter(j => j.operation_type === operation
        ? !j.operations_id || related.has(j.operations_id)
        : j.operation_type !== "TRANSACTION" || oldPayments.has(j.operations_id!));
      const attributed = !unassignedLoss || !reduction;
      findings.push({
        ...evidence, code: "aged_receivable", level: "question",
        cause_ids: attributed ? [...oldIds].map(id => "sale:" + id) : [],
        ...(attributed ? { sale_ids: [...oldIds], invoice_count: oldIds.size,
          oldest_invoice_date: old.map(p => p.invoice.create_date).sort()[0] } : {}),
        transaction_ids: [...oldPayments].sort((a, b) => a - b),
        journal_ids: oldJournals.flatMap(j => j.id ? [j.id] : []).sort((a, b) => a - b),
        message: attributed ? "Ostjal on tasumata arveid, mille tähtajast oli möödas üle 90 päeva."
          : "Ostjal jäi ka pärast mahakandmisi alles üle 90 päeva tähtaja ületanud nõudeid.",
        question: "Kas ostja tasub need arved või tuleks nõuet alla hinnata?",
        action: "Kontrolli ostjaga kokku lepitud maksetähtaega ja hinda laekumise tõenäosust.",
        amounts: { at_cutoff: atCutoff / 100, outstanding: outstanding / 100 },
      });
    }
    findings.push(...resolveDifferences(differences, sales));
  }

  compare(true, data.sales);
  compare(false, data.purchases);
  if (applicable && !data.transactions) gaps.add(linksMissing);
  if (gaps.size) return { findings, gaps: [...gaps], ...(gapClientIds.size
    ? { gapClientIds: [...gapClientIds].sort((a, b) => a - b) } : {}) };
  return applicable ? { findings } : { findings, notApplicable: "Arveid ega nende saldosid ei olnud." };
}
