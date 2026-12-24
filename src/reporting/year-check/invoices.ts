import { verifiedPostingEurAmount } from "../../account-postings.js";
import { invoiceLinksFromTransaction } from "../../banking/receipt-ledger-check.js";
import { addUtcDays, daysPastDue } from "../../date-utils.js";
import { eurGross, signedByInvoiceType } from "../../money.js";
import { exactCents } from "../../money-cents.js";
import { isOpeningBalanceJournal } from "../../opening-balance-journal.js";
import { hasWrongSaleInvoiceType, SALE_CREDIT_NOTE_TYPE } from "../../sales/credit-note.js";
import { isStrictDate } from "../../strict-date.js";
import type { Account, Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

type Invoice = SaleInvoice | PurchaseInvoice;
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

function cents(value: number | undefined): number | undefined {
  if (value == null) return undefined;
  try { return exactCents(value); } catch { return undefined; }
}

function indexBy<T>(rows: T[], key: (row: T) => number | undefined) {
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

function controlRole(a: Account, sales: boolean) {
  return sales
    ? a.account_type_est === "Varad" && !allowanceRole(a) &&
      /ostjate(?:lt)? .*arve|nõuded ostjate|trade receivables|accounts receivable/iu.test(a.name_est)
    : a.account_type_est === "Kohustused" &&
      /võlad (?:tarnijatele|hankijatele)|tarnijatele tasumata|trade payables|accounts payable/iu.test(a.name_est);
}

interface Allocation { date: string; amount: number; tx: number; client: Journal["clients_id"] }

/** List rows often lack items. A single explicit invoice backlink and
 * the matching registered contra leg can still prove a simple payment. */
function paymentLinks(
  sales: boolean, transactions: Transaction[], receipts: Map<number, Journal[]>,
  linked: Map<number, number[]>, accountOf: Map<number, number>,
) {
  const table = sales ? "sale_invoices" : "purchase_invoices";
  const allocations = new Map<number, Allocation[]>();
  const invalid = new Set<number>();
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
      else invalid.add(link.id);
    }
    const proven = j && t.cl_currencies_id === "EUR" && j.effective_date === t.date &&
      [...assigned.values()].reduce((s, v) => s + v, 0) <= (cents(t.amount) ?? 0) &&
      [...assigned].every(([account, total]) => total === j.postings
        .filter(p => !p.is_deleted && p.accounts_id === account && p.type === (sales ? "C" : "D"))
        .reduce((s, p) => s + (cents(verifiedPostingEurAmount(p, j)) ?? NaN), 0));
    for (const link of links) {
      if (!proven || invalid.has(link.id)) { invalid.add(link.id); continue; }
      if (!allocations.has(link.id)) allocations.set(link.id, []);
      allocations.get(link.id)!.push({ date: t.date, amount: exactCents(link.amount!), tx: t.id, client: j!.clients_id });
    }
  }
  return { allocations, invalid };
}

/** Reconstruct open positions twice. Subsequent collection mitigates ageing,
 * but cannot pay an invoice retroactively on the balance-sheet date. */
export function checkInvoices(data: YearLedger): CheckResult {
  const findings: Finding[] = [];
  const gaps = new Set<string>();
  const chart = new Map(data.accounts.map(a => [a.id, a]));
  const registered = data.journals.filter(j => j.registered && !j.is_deleted && j.effective_date <= data.asOf);
  const transactions = (data.transactions ?? []).filter(t => !t.is_deleted && t.status === "CONFIRMED" && t.date <= data.asOf);
  const receipts = indexBy(registered.filter(j => j.operation_type === "TRANSACTION"), j => j.operations_id);
  const clients = new Map((data.clients ?? []).map(c => [c.id, c.name]));
  let applicable = false;

  function compare(sales: boolean, source: Invoice[] | null) {
    if (!source) {
      gaps.add(sales ? "Müügiarveid ei saanud lugeda." : "Ostuarveid ei saanud lugeda.");
      return;
    }
    const operation = sales ? "SALE_INVOICE" : "PURCHASE_INVOICE";
    const normal = sales ? "D" : "C";
    const accountType = sales ? "Varad" : "Kohustused";
    const controls = new Set(data.accounts.filter(a => controlRole(a, sales)).map(a => a.id));
    const allowances = new Set(sales ? data.accounts.filter(allowanceRole).map(a => a.id) : []);
    const invoiceJournals = registered.filter(j => j.operation_type === operation);
    const sources = indexBy(invoiceJournals, j => j.operations_id);
    const byId = indexBy(invoiceJournals.filter(j => j.operations_id == null), j => j.id);
    const parties = new Map<number, Invoice[]>();
    const blocked = new Set<number>();
    const hold = (id: number, reason: string) => { blocked.add(id); gaps.add(reason); };
    const linked = new Map<number, number[]>();
    const accountOf = new Map<number, number>();
    for (const inv of [...source].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) {
      if (inv.is_deleted || inv.status === "PROJECT" || inv.status === "VOID") continue;
      if (!isStrictDate(inv.journal_date) || inv.status !== "CONFIRMED") {
        hold(inv.clients_id, sourceMissing);
        continue;
      }
      if (inv.journal_date > data.asOf || inv.paid_in_cash) continue;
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
      const possible = new Set(j?.postings.filter(p => !p.is_deleted &&
        chart.get(p.accounts_id)?.account_type_est === accountType && !chart.get(p.accounts_id)?.is_vat_account)
        .map(p => p.accounts_id));
      const account = explicit ?? (possible.size === 1 ? [...possible][0] : undefined);
      if (!j || !inv.id || !account || !possible.has(account) || j.effective_date !== inv.journal_date ||
        j.clients_id !== inv.clients_id || accountOf.has(inv.id)) {
        hold(inv.clients_id, sourceMissing);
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
    const byParty = indexBy(rows, j => j.clients_id ?? undefined);
    if (rows.some(j => !j.clients_id)) {
      gaps.add(rows.some(j => !j.clients_id && isOpeningBalanceJournal(j)) ? openingMissing : partyMissing);
      return;
    }
    const { allocations, invalid } = paymentLinks(sales, transactions, receipts, linked, accountOf);

    for (const client of [...new Set([...byParty.keys(), ...parties.keys()])].sort((a, b) => a - b)) {
      const invoices = parties.get(client) ?? [];
      const journals = byParty.get(client) ?? [];
      if (!journals.some(j => j.effective_date <= data.end) && !invoices.some(i => i.journal_date <= data.end)) continue;
      applicable = true;
      if (!data.transactions) hold(client, linksMissing);
      if (journals.some(isOpeningBalanceJournal)) hold(client, openingMissing);
      const positions = new Map<number, Position>();
      const payments = new Set<number>();
      for (const inv of invoices) {
        if (inv.cl_currencies_id !== "EUR") { hold(client, fxMissing); continue; }
        const gross = cents(inv.base_gross_price == null && inv.gross_price == null ? undefined : eurGross(inv));
        if (gross == null) { hold(client, sourceMissing); continue; }
        const amount = "sale_invoice_type" in inv ? signedByInvoiceType(gross, inv) : gross;
        const position = { invoice: inv, cutoff: inv.journal_date <= data.end ? amount : 0, remaining: amount };
        const links = allocations.get(inv.id!) ?? [];
        if (invalid.has(inv.id!) || inv.settlements?.length || inv.transactions?.some(id => !links.some(l => l.tx === id))) hold(client, linksMissing);
        for (const link of links) {
          if (link.client !== client) hold(client, linksMissing);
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
      let ledger = 0, subsequent = 0, allowance = 0;
      let unassignedLoss = 0, lossAtCutoff = 0, undatedPaid = 0, unassignedPayments = 0;
      for (const j of journals) {
        const loss = sales && j.postings.filter(p => !p.is_deleted).length === 2 && j.postings.some(p => {
          const a = chart.get(p.accounts_id);
          return !p.is_deleted && a?.account_type_est === "Kulud" && /lootusetu|ebatõenäoli|nõuete allahind|bad debt/iu.test(a.name_est);
        });
        for (const p of j.postings) {
          if (p.is_deleted || !(controls.has(p.accounts_id) || allowances.has(p.accounts_id))) continue;
          const amount = cents(verifiedPostingEurAmount(p, j));
          if (amount == null) { hold(client, sourceMissing); continue; }
          const change = p.type === normal ? amount : -amount;
          if (allowances.has(p.accounts_id)) { allowance -= change; continue; }
          const payment = j.operation_type === "TRANSACTION";
          if (j.effective_date <= data.end) {
            ledger += change;
            if (payment && !payments.has(j.operations_id!)) unassignedPayments -= change;
          } else if (j.operation_type !== operation && !(payment && payments.has(j.operations_id!)) && !loss) subsequent += change;
          if (!loss) continue;
          const matches = [...positions.values()].filter(pos => j.document_number && pos.invoice.number === j.document_number);
          if (matches.length !== 1) {
            if (j.effective_date <= data.end) lossAtCutoff -= change;
            unassignedLoss -= change;
            continue;
          }
          if (j.effective_date <= data.end) matches[0].cutoff += change;
          matches[0].remaining += change;
        }
      }
      let expected = -lossAtCutoff;
      let flagged = 0;
      const old: Position[] = [];
      for (const pos of positions.values()) {
        const inv = pos.invoice;
        expected += pos.cutoff;
        // Current status can expose a missing link, never date a payment.
        if (inv.payment_status === "PAID" && pos.remaining !== 0) {
          gaps.add(linksMissing);
          undatedPaid += pos.remaining;
          continue;
        }
        if (inv.payment_status === "PARTIALLY_PAID" && pos.remaining === cents(eurGross(inv))) hold(client, linksMissing);
        if (!sales || pos.cutoff <= 0 || pos.remaining <= 0 || !("sale_invoice_type" in inv)) continue;
        if (inv.is_hopeless || inv.is_doubtful) { flagged += pos.remaining; continue; }
        if (!isStrictDate(inv.create_date) || !Number.isSafeInteger(inv.term_days) || inv.term_days < 0) {
          gaps.add(dueMissing);
          continue;
        }
        if (daysPastDue(addUtcDays(inv.create_date, inv.term_days), data.end) > 90) old.push(pos);
      }
      if (blocked.has(client)) continue;
      if (flagged > allowance + unassignedLoss) gaps.add("Arve on märgitud kahtlaseks või lootusetuks. Allahindluse summat ei saanud kinnitada.");
      // The marked debt has already been excluded from the old pool.
      const reduction = Math.max(0, Math.max(0, allowance) + Math.max(0, unassignedLoss) - flagged);
      // When payment details are missing, do not report a discrepancy or
      // invent an allocation. Only keep independently open debts if the
      // registered payments explain the entire unassigned amount.
      if (undatedPaid || unassignedPayments) {
        gaps.add(linksMissing);
        if (undatedPaid !== unassignedPayments || expected - ledger !== undatedPaid) continue;
        expected -= undatedPaid;
      }
      if (unassignedLoss || lossAtCutoff) gaps.add("Kõiki mahakandmisi ei saanud üksikute arvetega siduda.");
      const evidence = {
        client_id: client, party: clients.get(client) ?? invoices[0]?.client_name,
        journal_ids: journals.flatMap(j => j.id ? [j.id] : []).sort((a, b) => a - b),
        account_ids: [...new Set(journals.flatMap(j => j.postings.filter(p => !p.is_deleted &&
          (controls.has(p.accounts_id) || allowances.has(p.accounts_id))).map(p => p.accounts_id)))].sort((a, b) => a - b),
        transaction_ids: [...payments].sort((a, b) => a - b), date: data.end,
      };
      if (ledger !== expected) {
        if (subsequent && ledger + subsequent === expected) { gaps.add(linksMissing); continue; }
        const ids = invoices.filter(i => i.journal_date <= data.end).map(i => i.id!);
        findings.push({
          ...evidence, ...(sales ? { sale_ids: ids } : { purchase_ids: ids }),
          code: "invoice_balance_mismatch", level: "question",
          message: sales ? "Ostja arvete jääk erineb pearaamatu saldost." : "Tarnija arvete jääk erineb pearaamatu saldost.",
          question: "Milline makse või parandus selgitab vahet?",
          action: "Võrdle arveid, maksete seoseid ja käsitsi tehtud kandeid.",
          amounts: { invoices: expected / 100, ledger: ledger / 100, difference: (ledger - expected) / 100 },
        });
        continue;
      }
      if (!old.length) continue;
      if (subsequent < 0) { gaps.add(linksMissing); continue; }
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
      findings.push({
        ...evidence, sale_ids: [...oldIds], code: "aged_receivable", level: "question",
        transaction_ids: [...oldPayments].sort((a, b) => a - b),
        journal_ids: oldJournals.flatMap(j => j.id ? [j.id] : []).sort((a, b) => a - b),
        message: "Ostjal on tasumata arveid, mille tähtajast oli möödas üle 90 päeva.",
        question: "Kas ostja tasub need arved või tuleks nõuet alla hinnata?",
        action: "Kontrolli ostjaga kokku lepitud maksetähtaega ja hinda laekumise tõenäosust.",
        amounts: { at_cutoff: atCutoff / 100, outstanding: outstanding / 100 },
      });
    }
  }

  compare(true, data.sales);
  compare(false, data.purchases);
  if (applicable && !data.transactions) gaps.add(linksMissing);
  if (gaps.size) return { findings, gaps: [...gaps] };
  return applicable ? { findings } : { findings, notApplicable: "Arveid ega nende saldosid ei olnud." };
}
